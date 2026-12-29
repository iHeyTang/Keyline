import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import type { McpToolDescriptor } from "./mcp/types.ts";
import { boundText } from "./protocol.ts";

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_READ_LINES = 400;
const MAX_READ_CHARS = 16_000;
const MAX_GLOB_RESULTS = 500;
const MAX_GLOB_VISITS = 20_000;
const MAX_GREP_RESULTS = 200;
const MAX_GREP_FILES = 4_000;
const MAX_GREP_FILE_BYTES = 1024 * 1024;
const MAX_GREP_MS = 3_000;
const MAX_PATCH_BYTES = 512 * 1024;
const MAX_DIFF_PREVIEW_CHARS = 4_000;

const DEFAULT_IGNORED_DIRS = new Set([
  ".git",
  ".svn",
  ".hg",
  "node_modules",
  ".worktrees",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".cache",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
]);

const ALWAYS_BLOCKED_SEGMENTS = new Set([
  ".git",
  ".svn",
  ".hg",
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  ".npmrc",
  ".yarnrc",
  ".pypirc",
  ".netrc",
  ".gemrc",
  ".htpasswd",
  ".vault-token",
]);

const SAFE_ENV_TEMPLATE_RE = /^\.env\.(?:example|sample|template|defaults|dist|schema)$/i;
const BLOCKED_ENV_RE = /^\.env(?:\.|$)/i;
const BLOCKED_SECRET_DOT_RE = /^\.(?:secret|secrets|token|tokens|auth|keyline)(?:\.|$|-|_)/i;
const BLOCKED_SENSITIVE_NAME_RE =
  /^(?:id_(?:rsa|ed25519|ecdsa|dsa)|authorized_keys|known_hosts|credentials?\.(?:json|ya?ml|toml|ini|xml|txt)|secrets?\.(?:json|ya?ml|toml|ini|xml|txt)|service[-_]?account.*\.json)$/i;
const BLOCKED_SENSITIVE_EXT_RE = /\.(?:pem|key|pfx|p12|p8|jks|keystore|kdbx|sqlite3?|db)$/i;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|(?:com|lpt)\d)(?:\.|$)/i;

const blockedPathError = () =>
  new Error("路径越界、包含符号链接或命中敏感文件限制，只能操作当前工作区内的普通文本文件。");

export const codeReadTools: McpToolDescriptor[] = [
  {
    name: "read_file",
    description:
      "按行范围读取当前工作区内的 UTF-8 文本文件，返回带行号内容、总行数与全文 SHA-256 hash。支持读取 .gitignore、.github 等常规配置文件，禁止访问密钥与越界路径。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { type: "string", description: "工作区内的相对路径（使用 / 分隔）。" },
        startLine: { type: "integer", minimum: 1, description: "起始行号（1-based，默认 1）。" },
        endLine: { type: "integer", minimum: 1, description: "结束行号（1-based，含该行；单次最多 400 行）。" },
      },
    },
  },
  {
    name: "glob",
    description:
      "按 glob 模式递归查找当前工作区内的文件（支持 **、*、?、{a,b}），自动忽略 .git、node_modules 与构建产物目录。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["pattern"],
      properties: {
        pattern: { type: "string", description: "如 **/*.ts、src/**/*.{ts,tsx}、package.json。" },
        path: { type: "string", description: "可选相对子目录，默认工作区根目录。" },
        limit: { type: "integer", minimum: 1, maximum: MAX_GLOB_RESULTS, description: "返回条数上限（默认 200）。" },
      },
    },
  },
  {
    name: "grep",
    description:
      "在当前工作区文本文件中检索正则或字面量，返回精确文件路径、行号与上下文。默认跳过 .git、node_modules 与二进制文件。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["pattern"],
      properties: {
        pattern: { type: "string", minLength: 1, maxLength: 500, description: "正则表达式或字面量。" },
        path: { type: "string", description: "可选相对目录或单文件路径，默认工作区根目录。" },
        glob: { type: "string", description: "可选文件过滤 glob，如 *.ts 或 packages/**/*.ts。" },
        literal: { type: "boolean", description: "为 true 时按字面量匹配（不解析正则）。" },
        caseInsensitive: { type: "boolean", description: "是否忽略大小写。" },
        contextLines: { type: "integer", minimum: 0, maximum: 5, description: "每条命中附带前后上下文行数（默认 0）。" },
        limit: { type: "integer", minimum: 1, maximum: MAX_GREP_RESULTS, description: "最大命中条数（默认 60）。" },
      },
    },
  },
  {
    name: "update_plan",
    description:
      "记录或更新当前任务在对话流中的实时执行计划与步骤进度（无副作用）。开始多步执行或切换阶段时调用，支持附带简洁 title、结果备注 note 与已过目方案文档 linkedDocKey；不要用写方案文档代替实时执行进度。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["items"],
      properties: {
        title: { type: "string", maxLength: 120 },
        explanation: { type: "string", maxLength: 400 },
        linkedDocKey: { type: "string", maxLength: 160 },
        linkedDocId: { type: "string", maxLength: 120 },
        items: {
          type: "array",
          minItems: 1,
          maxItems: 24,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["step", "status"],
            properties: {
              step: { type: "string", minLength: 1, maxLength: 240 },
              status: { type: "string", enum: ["pending", "in_progress", "completed", "blocked", "skipped"] },
              note: { type: "string", maxLength: 200 },
            },
          },
        },
      },
    },
  },
];

export const codeWriteTools: McpToolDescriptor[] = [
  {
    name: "edit_file",
    description:
      "精准编辑当前工作区内的 UTF-8 文本文件。支持单处替换（oldText/newText）、多处替换（edits）或新建文件（create=true + content）。oldText 须与原文件精确唯一匹配（不含 read_file 行号前缀），支持 expectedHash 防并发覆盖。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { type: "string", description: "工作区内的相对文件路径。" },
        oldText: { type: "string", description: "要替换的原始精确文本片段。" },
        newText: { type: "string", description: "替换后的新文本片段（传空字符串表示删除）。" },
        replaceAll: { type: "boolean", description: "是否替换全部命中（默认 false，要求唯一匹配）。" },
        edits: {
          type: "array",
          minItems: 1,
          maxItems: 50,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["oldText", "newText"],
            properties: {
              oldText: { type: "string", minLength: 1 },
              newText: { type: "string" },
              replaceAll: { type: "boolean" },
            },
          },
        },
        content: { type: "string", description: "新建文件或整文件覆写时的完整内容。" },
        create: { type: "boolean", description: "新建文件（自动创建父目录，若文件已存在且未传 expectedHash 则拒绝）。" },
        expectedHash: { type: "string", description: "可选，来自 read_file 的 SHA-256 hash。" },
      },
    },
  },
  {
    name: "apply_patch",
    description:
      "原子应用多文件补丁（Codex *** Begin Patch 格式，支持 *** Add File / *** Update File / *** Move to / *** Delete File 与 @@ 上下文块）。所有文件和块先在内存校验通过后再统一落盘。",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["patch"],
      properties: {
        patch: { type: "string", minLength: 1, maxLength: MAX_PATCH_BYTES },
      },
    },
  },
];

export const CODE_READ_TOOL_NAMES = new Set(codeReadTools.map((t) => t.name));
export const CODE_WRITE_TOOL_NAMES = new Set(codeWriteTools.map((t) => t.name));
export const ALL_CODE_TOOL_NAMES = new Set([...CODE_READ_TOOL_NAMES, ...CODE_WRITE_TOOL_NAMES]);

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function isPermittedSegment(segment: string): boolean {
  if (!segment || segment.trim() !== segment) return false;
  if (segment === "." || segment === "..") return false;
  if (/[\\\/:\0-\x1f\x7f]|[. ]$/.test(segment)) return false;
  if (WINDOWS_RESERVED_RE.test(segment)) return false;
  const lower = segment.toLowerCase();
  if (ALWAYS_BLOCKED_SEGMENTS.has(lower)) return false;
  if (BLOCKED_ENV_RE.test(segment) && !SAFE_ENV_TEMPLATE_RE.test(segment)) return false;
  if (BLOCKED_SECRET_DOT_RE.test(segment)) return false;
  if (BLOCKED_SENSITIVE_NAME_RE.test(segment)) return false;
  if (BLOCKED_SENSITIVE_EXT_RE.test(segment)) return false;
  return true;
}

function normalizeRelParts(rawPath: string, allowRoot = false): string[] {
  const cleaned = rawPath.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (!cleaned || cleaned === ".") {
    if (allowRoot) return [];
    throw blockedPathError();
  }
  if (cleaned.startsWith("/") || /^[A-Za-z]:/.test(cleaned)) {
    throw blockedPathError();
  }
  const parts = cleaned.split("/");
  if (!parts.every(isPermittedSegment)) {
    throw blockedPathError();
  }
  return parts;
}

function canonicalRoot(root: string): string {
  try {
    const resolved = realpathSync(root);
    if (!statSync(resolved).isDirectory()) throw blockedPathError();
    return resolved;
  } catch {
    throw blockedPathError();
  }
}

/**
 * Resolves a relative path inside `root` while rejecting symlinks on every existing
 * path component and guaranteeing canonical containment within `root`.
 */
function resolveSafeWorkspacePath(
  root: string,
  rawPath: string,
  opts: { allowRoot?: boolean; allowMissingLeaf?: boolean; allowMissingParents?: boolean } = {},
): { canonicalRootDir: string; absPath: string; relPath: string; parts: string[] } {
  const rootDir = canonicalRoot(root);
  const parts = normalizeRelParts(rawPath, opts.allowRoot);
  if (parts.length === 0) {
    return { canonicalRootDir: rootDir, absPath: rootDir, relPath: ".", parts };
  }
  let cursor = rootDir;
  for (let i = 0; i < parts.length; i += 1) {
    const isLeaf = i === parts.length - 1;
    cursor = join(cursor, parts[i]!);
    const st = lstatSync(cursor, { throwIfNoEntry: false });
    if (!st) {
      if (isLeaf && (opts.allowMissingLeaf || opts.allowMissingParents)) {
        break;
      }
      if (!isLeaf && opts.allowMissingParents) {
        // Remaining segments do not exist yet; validate the final logical path stays inside root.
        cursor = join(rootDir, ...parts);
        break;
      }
      throw Object.assign(new Error(`文件或目录不存在：${parts.join("/")}`), { code: "ENOENT" });
    }
    if (st.isSymbolicLink()) throw blockedPathError();
    if (!isLeaf && !st.isDirectory()) {
      throw new Error(`路径前缀不是目录：${parts.slice(0, i + 1).join("/")}`);
    }
    if (realpathSync(cursor) !== cursor) throw blockedPathError();
  }
  const finalAbs = join(rootDir, ...parts);
  const rel = relative(rootDir, finalAbs);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw blockedPathError();
  }
  return { canonicalRootDir: rootDir, absPath: finalAbs, relPath: parts.join("/"), parts };
}

function readUtf8FileStrict(absPath: string): { content: string; hash: string; mode: number; bytes: number } {
  const fd = openSync(absPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink > 1) throw blockedPathError();
    if (st.size > MAX_FILE_BYTES) {
      throw new Error(`文件超过 ${MAX_FILE_BYTES / (1024 * 1024)} MiB 读取上限。`);
    }
    const buf = readFileSync(fd);
    if (buf.length > MAX_FILE_BYTES) {
      throw new Error(`文件超过 ${MAX_FILE_BYTES / (1024 * 1024)} MiB 读取上限。`);
    }
    if (buf.includes(0)) {
      throw new Error("不支持读取二进制文件（包含 NUL 字节）。");
    }
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
    return { content, hash: sha256(buf), mode: st.mode & 0o777, bytes: buf.length };
  } finally {
    closeSync(fd);
  }
}

function splitLinesPreservingStyle(text: string): { lines: string[]; eol: "\r\n" | "\n"; trailingNewline: boolean } {
  const eol: "\r\n" | "\n" = text.includes("\r\n") && !text.replace(/\r\n/g, "").includes("\n") ? "\r\n" : "\n";
  const normalized = text.replace(/\r\n/g, "\n");
  const trailingNewline = normalized.endsWith("\n");
  const body = trailingNewline ? normalized.slice(0, -1) : normalized;
  const lines = body.length === 0 && !trailingNewline ? [] : body.split("\n");
  return { lines, eol, trailingNewline };
}

function computeLineChangeStats(before: string, after: string): { linesAdded: number; linesRemoved: number } {
  const a = before.length === 0 ? [] : before.replace(/\r\n/g, "\n").split("\n");
  const b = after.length === 0 ? [] : after.replace(/\r\n/g, "\n").split("\n");
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1;
  const removedSlice = a.slice(prefix, a.length - suffix);
  const addedSlice = b.slice(prefix, b.length - suffix);
  return { linesAdded: addedSlice.length, linesRemoved: removedSlice.length };
}

function buildCompactUnifiedDiff(relPath: string, before: string, after: string): string {
  const a = before.length === 0 ? [] : before.replace(/\r\n/g, "\n").split("\n");
  const b = after.length === 0 ? [] : after.replace(/\r\n/g, "\n").split("\n");
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1;
  const ctxStart = Math.max(0, prefix - 2);
  const aEnd = Math.min(a.length, a.length - suffix + 2);
  const bEnd = Math.min(b.length, b.length - suffix + 2);
  const out: string[] = [
    `--- a/${relPath}`,
    `+++ b/${relPath}`,
    `@@ -${ctxStart + 1},${Math.max(0, aEnd - ctxStart)} +${ctxStart + 1},${Math.max(0, bEnd - ctxStart)} @@`,
  ];
  for (let i = ctxStart; i < prefix; i += 1) out.push(` ${a[i]}`);
  for (let i = prefix; i < a.length - suffix; i += 1) out.push(`-${a[i]}`);
  for (let i = prefix; i < b.length - suffix; i += 1) out.push(`+${b[i]}`);
  for (let i = a.length - suffix; i < aEnd; i += 1) out.push(` ${a[i]}`);
  return boundText(out.join("\n"), MAX_DIFF_PREVIEW_CHARS);
}

function ensureSafeParentDirs(rootDir: string, parts: string[]): void {
  let cursor = rootDir;
  for (let i = 0; i < parts.length - 1; i += 1) {
    cursor = join(cursor, parts[i]!);
    const st = lstatSync(cursor, { throwIfNoEntry: false });
    if (!st) {
      mkdirSync(cursor, { mode: 0o755 });
    } else if (st.isSymbolicLink() || !st.isDirectory()) {
      throw blockedPathError();
    }
  }
}

function atomicWriteUtf8(absPath: string, content: string, existingMode?: number): { hash: string; bytes: number } {
  if (content.includes("\0")) throw blockedPathError();
  const bytes = Buffer.from(content, "utf8");
  if (bytes.length > MAX_FILE_BYTES) {
    throw new Error(`写入内容超过 ${MAX_FILE_BYTES / (1024 * 1024)} MiB 上限。`);
  }
  const tmpPath = join(dirname(absPath), `.keyline-edit-${randomUUID().slice(0, 12)}`);
  writeFileSync(tmpPath, bytes, { flag: "wx", mode: existingMode ?? 0o644 });
  try {
    renameSync(tmpPath, absPath);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
  return { hash: sha256(bytes), bytes: bytes.length };
}

/**
 * Compiles a glob pattern (supporting `**`, `*`, `?`, `{a,b}`, `[abc]`) into a RegExp
 * matching POSIX-normalized relative paths.
 */
export function compileGlobRegExp(rawPattern: string): RegExp {
  const pattern = rawPattern.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!pattern || pattern.length > 400) {
    throw new Error("请提供有效的 glob 模式（1–400 字符）。");
  }
  let re = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          re += "(?:.+/)?";
          i += 3;
          continue;
        }
        re += ".*";
        i += 2;
        continue;
      }
      re += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      re += "[^/]";
      i += 1;
      continue;
    }
    if (ch === "{") {
      const close = pattern.indexOf("}", i + 1);
      if (close > i + 1 && !pattern.slice(i + 1, close).includes("{")) {
        const alts = pattern
          .slice(i + 1, close)
          .split(",")
          .map((alt) => alt.replace(/[.+^$|()[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]"));
        re += `(?:${alts.join("|")})`;
        i = close + 1;
        continue;
      }
    }
    if (ch === "[") {
      const close = pattern.indexOf("]", i + 1);
      if (close > i + 1) {
        const body = pattern.slice(i + 1, close).replace(/^!/, "^");
        re += `[${body}]`;
        i = close + 1;
        continue;
      }
    }
    re += ch.replace(/[.+^$|()[\]\\]/g, "\\$&");
    i += 1;
  }
  re += "$";
  return new RegExp(re);
}

function matchesFileGlob(relPath: string, matcher: RegExp, matchBasename: boolean): boolean {
  if (matcher.test(relPath)) return true;
  if (matchBasename) {
    const base = posix.basename(relPath);
    if (matcher.test(base)) return true;
  }
  return false;
}

export function workspaceReadFile(root: string, args: Record<string, unknown>) {
  const rawPath = typeof args.path === "string" ? args.path : "";
  const { absPath, relPath } = resolveSafeWorkspacePath(root, rawPath);
  const { content, hash, bytes } = readUtf8FileStrict(absPath);
  const normalized = content.replace(/\r\n/g, "\n");
  const allLines = normalized.length === 0 ? [] : normalized.split("\n");
  const totalLines = allLines.length;
  const startLine = Number.isSafeInteger(args.startLine) ? Math.max(1, Number(args.startLine)) : 1;
  const requestedEnd = Number.isSafeInteger(args.endLine)
    ? Math.max(startLine, Number(args.endLine))
    : startLine + 249;
  const cappedEnd = Math.min(totalLines, startLine + MAX_READ_LINES - 1, requestedEnd);

  const numbered: string[] = [];
  let charCount = 0;
  let actualEnd = startLine - 1;
  for (let lineNo = startLine; lineNo <= cappedEnd; lineNo += 1) {
    const formatted = `${lineNo}: ${allLines[lineNo - 1] ?? ""}`;
    if (numbered.length > 0 && charCount + formatted.length + 1 > MAX_READ_CHARS) {
      break;
    }
    const lineOut = formatted.length > MAX_READ_CHARS ? `${formatted.slice(0, MAX_READ_CHARS)}…[行过长已截断]` : formatted;
    numbered.push(lineOut);
    charCount += lineOut.length + 1;
    actualEnd = lineNo;
  }
  const truncated = actualEnd < totalLines;
  return {
    path: relPath,
    hash,
    bytes,
    totalLines,
    startLine: totalLines === 0 ? 0 : Math.min(startLine, totalLines),
    endLine: totalLines === 0 ? 0 : Math.max(actualEnd, 0),
    truncated,
    ...(truncated ? { nextStartLine: actualEnd + 1 } : {}),
    content: numbered.join("\n"),
  };
}

export function workspaceGlob(root: string, args: Record<string, unknown>) {
  const rawPattern = typeof args.pattern === "string" ? args.pattern.trim() : "";
  if (!rawPattern) throw new Error("请提供 glob 匹配模式。");
  const rawSubPath = typeof args.path === "string" ? args.path.trim() : ".";
  const limit = Number.isSafeInteger(args.limit)
    ? Math.max(1, Math.min(MAX_GLOB_RESULTS, Number(args.limit)))
    : 200;
  const { canonicalRootDir, absPath: baseAbs, relPath: baseRel } = resolveSafeWorkspacePath(root, rawSubPath, {
    allowRoot: true,
  });
  const baseStat = lstatSync(baseAbs, { throwIfNoEntry: false });
  if (!baseStat || baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
    throw new Error(`目标目录不存在或不可访问：${baseRel}`);
  }
  const matcher = compileGlobRegExp(rawPattern);
  const matchBasename = !rawPattern.includes("/");
  const matches: string[] = [];
  let visited = 0;
  let truncated = false;

  const stack: Array<{ abs: string; rel: string }> = [{ abs: baseAbs, rel: baseRel === "." ? "" : baseRel }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current.abs, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const subdirs: Array<{ abs: string; rel: string }> = [];
    for (const entry of entries) {
      if (++visited > MAX_GLOB_VISITS) {
        truncated = true;
        break;
      }
      if (entry.isSymbolicLink() || !isPermittedSegment(entry.name)) continue;
      const childRel = current.rel ? `${current.rel}/${entry.name}` : entry.name;
      const childAbs = join(current.abs, entry.name);
      if (entry.isDirectory()) {
        if (DEFAULT_IGNORED_DIRS.has(entry.name)) continue;
        subdirs.push({ abs: childAbs, rel: childRel });
      } else if (entry.isFile()) {
        const relToSearchRoot =
          baseRel === "." ? childRel : childRel.startsWith(`${baseRel}/`) ? childRel.slice(baseRel.length + 1) : childRel;
        if (matchesFileGlob(relToSearchRoot, matcher, matchBasename) || matchesFileGlob(childRel, matcher, false)) {
          matches.push(childRel);
          if (matches.length >= limit) {
            truncated = true;
            break;
          }
        }
      }
    }
    if (truncated) break;
    for (let i = subdirs.length - 1; i >= 0; i -= 1) {
      stack.push(subdirs[i]!);
    }
  }

  return {
    root: baseRel === "." ? "." : relative(canonicalRootDir, baseAbs).split(sep).join("/"),
    pattern: rawPattern,
    matches,
    count: matches.length,
    truncated,
  };
}

export function workspaceGrep(root: string, args: Record<string, unknown>) {
  const rawPattern = typeof args.pattern === "string" ? args.pattern : "";
  if (!rawPattern || rawPattern.length > 500) {
    throw new Error("请提供有效的搜索模式（1–500 字符）。");
  }
  const literal = args.literal === true;
  const caseInsensitive = args.caseInsensitive === true;
  const contextLines = Number.isSafeInteger(args.contextLines)
    ? Math.max(0, Math.min(5, Number(args.contextLines)))
    : 0;
  const limit = Number.isSafeInteger(args.limit)
    ? Math.max(1, Math.min(MAX_GREP_RESULTS, Number(args.limit)))
    : 60;
  const rawSubPath = typeof args.path === "string" ? args.path.trim() : ".";
  const rawGlob = typeof args.glob === "string" && args.glob.trim() ? args.glob.trim() : undefined;

  let regex: RegExp;
  try {
    const source = literal ? rawPattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : rawPattern;
    regex = new RegExp(source, caseInsensitive ? "i" : "");
  } catch (err) {
    throw new Error(`正则表达式无效：${err instanceof Error ? err.message : String(err)}`);
  }

  const globMatcher = rawGlob ? compileGlobRegExp(rawGlob) : undefined;
  const globMatchBasename = rawGlob ? !rawGlob.includes("/") : false;

  const { absPath: targetAbs, relPath: targetRel } = resolveSafeWorkspacePath(root, rawSubPath, { allowRoot: true });
  const targetStat = lstatSync(targetAbs, { throwIfNoEntry: false });
  if (!targetStat || targetStat.isSymbolicLink()) {
    throw blockedPathError();
  }

  const matches: Array<{ path: string; line: number; text: string; before?: string[]; after?: string[] }> = [];
  const matchedFiles = new Set<string>();
  let filesScanned = 0;
  let truncated = false;
  const deadline = Date.now() + MAX_GREP_MS;

  const scanFile = (absFile: string, relFile: string) => {
    if (filesScanned >= MAX_GREP_FILES || Date.now() > deadline) {
      truncated = true;
      return;
    }
    if (globMatcher && !matchesFileGlob(relFile, globMatcher, globMatchBasename)) return;
    let buf: Buffer;
    try {
      const fd = openSync(absFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const st = fstatSync(fd);
        if (!st.isFile() || st.size === 0 || st.size > MAX_GREP_FILE_BYTES) return;
        buf = readFileSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch {
      return;
    }
    filesScanned += 1;
    // Skip binary files quickly by checking initial slice + full NUL byte scan.
    if (buf.subarray(0, 8192).includes(0) || buf.includes(0)) return;
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
    } catch {
      return;
    }
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    for (let idx = 0; idx < lines.length; idx += 1) {
      const lineText = lines[idx]!;
      if (!regex.test(lineText)) continue;
      matchedFiles.add(relFile);
      const entry: { path: string; line: number; text: string; before?: string[]; after?: string[] } = {
        path: relFile,
        line: idx + 1,
        text: boundText(lineText, 400),
      };
      if (contextLines > 0) {
        const before = lines.slice(Math.max(0, idx - contextLines), idx).map((l) => boundText(l, 300));
        const after = lines.slice(idx + 1, Math.min(lines.length, idx + 1 + contextLines)).map((l) => boundText(l, 300));
        if (before.length) entry.before = before;
        if (after.length) entry.after = after;
      }
      matches.push(entry);
      if (matches.length >= limit) {
        truncated = true;
        return;
      }
    }
  };

  if (targetStat.isFile()) {
    scanFile(targetAbs, targetRel);
  } else if (targetStat.isDirectory()) {
    const stack: Array<{ abs: string; rel: string }> = [{ abs: targetAbs, rel: targetRel === "." ? "" : targetRel }];
    while (stack.length > 0 && !truncated) {
      const current = stack.pop()!;
      let entries;
      try {
        entries = readdirSync(current.abs, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      const subdirs: Array<{ abs: string; rel: string }> = [];
      for (const entry of entries) {
        if (truncated) break;
        if (entry.isSymbolicLink() || !isPermittedSegment(entry.name)) continue;
        const childRel = current.rel ? `${current.rel}/${entry.name}` : entry.name;
        const childAbs = join(current.abs, entry.name);
        if (entry.isDirectory()) {
          if (DEFAULT_IGNORED_DIRS.has(entry.name)) continue;
          subdirs.push({ abs: childAbs, rel: childRel });
        } else if (entry.isFile()) {
          scanFile(childAbs, childRel);
        }
      }
      for (let i = subdirs.length - 1; i >= 0; i -= 1) {
        stack.push(subdirs[i]!);
      }
    }
  } else {
    throw blockedPathError();
  }

  return {
    pattern: rawPattern,
    matches,
    count: matches.length,
    filesMatched: matchedFiles.size,
    filesScanned,
    truncated,
  };
}

export interface PreparedWorkspaceEdit {
  relPath: string;
  absPath: string;
  rootDir: string;
  parts: string[];
  created: boolean;
  before: string;
  after: string;
  existingMode?: number;
  replacements: number;
  linesAdded: number;
  linesRemoved: number;
  diff: string;
}

export function prepareWorkspaceEdit(root: string, args: Record<string, unknown>): PreparedWorkspaceEdit {
  const rawPath = typeof args.path === "string" ? args.path : "";
  const isCreate = args.create === true;
  const hasContent = typeof args.content === "string";
  const hasSingleEdit = typeof args.oldText === "string" && typeof args.newText === "string";
  const hasMultiEdits = Array.isArray(args.edits) && args.edits.length > 0;
  const expectedHash = typeof args.expectedHash === "string" && args.expectedHash.trim() ? args.expectedHash.trim() : undefined;

  if (!hasContent && !hasSingleEdit && !hasMultiEdits) {
    throw new Error("请提供 oldText/newText、edits 或新建文件所需的 content。");
  }
  if ((hasSingleEdit || hasMultiEdits) && hasContent) {
    throw new Error("不能同时传入 content 与 oldText/edits，请选择一种编辑方式。");
  }

  const { canonicalRootDir, absPath, relPath, parts } = resolveSafeWorkspacePath(root, rawPath, {
    allowMissingLeaf: isCreate || hasContent,
    allowMissingParents: isCreate || hasContent,
  });

  const existingStat = lstatSync(absPath, { throwIfNoEntry: false });
  if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isFile())) {
    throw blockedPathError();
  }

  if (hasContent) {
    if (existingStat) {
      const current = readUtf8FileStrict(absPath);
      if (!expectedHash || current.hash !== expectedHash) {
        throw new Error("文件已存在。修改已有文件请优先使用 oldText/newText 或传入读取结果的 expectedHash。");
      }
      const after = args.content as string;
      const stats = computeLineChangeStats(current.content, after);
      return {
        relPath,
        absPath,
        rootDir: canonicalRootDir,
        parts,
        created: false,
        before: current.content,
        after,
        existingMode: current.mode,
        replacements: 1,
        ...stats,
        diff: buildCompactUnifiedDiff(relPath, current.content, after),
      };
    }
    const after = args.content as string;
    const stats = computeLineChangeStats("", after);
    return {
      relPath,
      absPath,
      rootDir: canonicalRootDir,
      parts,
      created: true,
      before: "",
      after,
      replacements: 1,
      ...stats,
      diff: buildCompactUnifiedDiff(relPath, "", after),
    };
  }

  if (!existingStat) {
    throw new Error(`找不到要编辑的文件：${relPath}。如需新建文件，请传 create=true 和 content。`);
  }
  const current = readUtf8FileStrict(absPath);
  if (expectedHash && current.hash !== expectedHash) {
    throw new Error("文件已变化，请重新使用 read_file 读取后再编辑。");
  }

  const editList: Array<{ oldText: string; newText: string; replaceAll: boolean }> = [];
  if (hasSingleEdit) {
    editList.push({
      oldText: args.oldText as string,
      newText: args.newText as string,
      replaceAll: args.replaceAll === true,
    });
  } else if (hasMultiEdits) {
    for (const item of args.edits as unknown[]) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error("edits 每项必须为包含 oldText 与 newText 的对象。");
      }
      const rec = item as Record<string, unknown>;
      if (typeof rec.oldText !== "string" || typeof rec.newText !== "string") {
        throw new Error("edits 每项必须提供字符串类型的 oldText 与 newText。");
      }
      editList.push({
        oldText: rec.oldText,
        newText: rec.newText,
        replaceAll: rec.replaceAll === true,
      });
    }
  }

  let updated = current.content;
  let totalReplacements = 0;
  for (let i = 0; i < editList.length; i += 1) {
    const { oldText, newText, replaceAll } = editList[i]!;
    if (!oldText) throw new Error(`第 ${i + 1} 处编辑的 oldText 不能为空。`);
    if (oldText === newText) throw new Error(`第 ${i + 1} 处编辑的 oldText 与 newText 相同。`);
    const first = updated.indexOf(oldText);
    if (first === -1) {
      throw new Error(`第 ${i + 1} 处编辑未在 ${relPath} 中找到匹配的 oldText（请确认不含行号前缀且空白符一致）。`);
    }
    if (replaceAll) {
      const partsSplit = updated.split(oldText);
      totalReplacements += partsSplit.length - 1;
      updated = partsSplit.join(newText);
    } else {
      const second = updated.indexOf(oldText, first + oldText.length);
      if (second !== -1) {
        throw new Error(`第 ${i + 1} 处编辑在 ${relPath} 中命中多处，请补充更多上下文或设置 replaceAll=true。`);
      }
      updated = updated.slice(0, first) + newText + updated.slice(first + oldText.length);
      totalReplacements += 1;
    }
  }

  const stats = computeLineChangeStats(current.content, updated);
  return {
    relPath,
    absPath,
    rootDir: canonicalRootDir,
    parts,
    created: false,
    before: current.content,
    after: updated,
    existingMode: current.mode,
    replacements: totalReplacements,
    ...stats,
    diff: buildCompactUnifiedDiff(relPath, current.content, updated),
  };
}

export function commitWorkspaceEdit(prepared: PreparedWorkspaceEdit) {
  ensureSafeParentDirs(prepared.rootDir, prepared.parts);
  if (!prepared.created) {
    const fresh = readUtf8FileStrict(prepared.absPath);
    if (fresh.content !== prepared.before) {
      throw new Error("文件在审批或写入期间发生变化，请重新读取后再试。");
    }
  } else if (lstatSync(prepared.absPath, { throwIfNoEntry: false })) {
    throw new Error(`文件在写入前已存在：${prepared.relPath}`);
  }
  const written = atomicWriteUtf8(prepared.absPath, prepared.after, prepared.existingMode);
  return {
    ok: true,
    path: prepared.relPath,
    created: prepared.created,
    hash: written.hash,
    bytes: written.bytes,
    replacements: prepared.replacements,
    linesAdded: prepared.linesAdded,
    linesRemoved: prepared.linesRemoved,
    diff: prepared.diff,
  };
}

// =========================================================================
// Codex-compatible `apply_patch` parser & two-phase atomic applicator
// =========================================================================

interface PatchHunk {
  contextHeader?: string;
  lines: Array<{ kind: "context" | "remove" | "add"; text: string }>;
  eof: boolean;
}

type ParsedPatchOp =
  | { kind: "add"; path: string; contentLines: string[] }
  | { kind: "delete"; path: string }
  | { kind: "update"; path: string; moveTo?: string; hunks: PatchHunk[] };

export function parseCodexPatch(rawPatch: string): ParsedPatchOp[] {
  const normalized = rawPatch.replace(/\r\n/g, "\n").trim();
  const lines = normalized.split("\n");
  if (lines[0]?.trim() !== "*** Begin Patch") {
    throw new Error("补丁必须以 `*** Begin Patch` 开头。");
  }
  let endIndex = -1;
  for (let i = lines.length - 1; i > 0; i -= 1) {
    if (lines[i]?.trim() === "*** End Patch") {
      endIndex = i;
      break;
    }
  }
  if (endIndex === -1) {
    throw new Error("补丁必须以 `*** End Patch` 结尾。");
  }
  const ops: ParsedPatchOp[] = [];
  let i = 1;
  while (i < endIndex) {
    const header = lines[i]!;
    if (header.startsWith("*** Add File: ")) {
      const target = header.slice("*** Add File: ".length).trim();
      if (!target) throw new Error("Add File 缺少文件路径。");
      i += 1;
      const contentLines: string[] = [];
      while (i < endIndex && !lines[i]!.startsWith("*** ")) {
        const line = lines[i]!;
        if (!line.startsWith("+")) {
          throw new Error(`Add File (${target}) 的内容行必须以 + 开头。`);
        }
        contentLines.push(line.slice(1));
        i += 1;
      }
      ops.push({ kind: "add", path: target, contentLines });
      continue;
    }
    if (header.startsWith("*** Delete File: ")) {
      const target = header.slice("*** Delete File: ".length).trim();
      if (!target) throw new Error("Delete File 缺少文件路径。");
      ops.push({ kind: "delete", path: target });
      i += 1;
      continue;
    }
    if (header.startsWith("*** Update File: ")) {
      const target = header.slice("*** Update File: ".length).trim();
      if (!target) throw new Error("Update File 缺少文件路径。");
      i += 1;
      let moveTo: string | undefined;
      if (i < endIndex && lines[i]!.startsWith("*** Move to: ")) {
        moveTo = lines[i]!.slice("*** Move to: ".length).trim();
        if (!moveTo) throw new Error("Move to 缺少目标路径。");
        i += 1;
      }
      const hunks: PatchHunk[] = [];
      let currentHunk: PatchHunk | undefined;
      while (i < endIndex && !lines[i]!.startsWith("*** Add File: ") && !lines[i]!.startsWith("*** Delete File: ") && !lines[i]!.startsWith("*** Update File: ")) {
        const line = lines[i]!;
        if (line === "*** End of File") {
          if (currentHunk) currentHunk.eof = true;
          i += 1;
          continue;
        }
        if (line.startsWith("@@")) {
          currentHunk = {
            contextHeader: line.slice(2).trim() || undefined,
            lines: [],
            eof: false,
          };
          hunks.push(currentHunk);
          i += 1;
          continue;
        }
        if (!currentHunk) {
          currentHunk = { lines: [], eof: false };
          hunks.push(currentHunk);
        }
        if (line.startsWith(" ")) {
          currentHunk.lines.push({ kind: "context", text: line.slice(1) });
        } else if (line.startsWith("-")) {
          currentHunk.lines.push({ kind: "remove", text: line.slice(1) });
        } else if (line.startsWith("+")) {
          currentHunk.lines.push({ kind: "add", text: line.slice(1) });
        } else if (line === "") {
          currentHunk.lines.push({ kind: "context", text: "" });
        } else {
          throw new Error(`Update File (${target}) 含无法识别的补丁行：${boundText(line, 80)}`);
        }
        i += 1;
      }
      if (hunks.length === 0 && !moveTo) {
        throw new Error(`Update File (${target}) 缺少修改块。`);
      }
      ops.push({ kind: "update", path: target, ...(moveTo ? { moveTo } : {}), hunks });
      continue;
    }
    if (header.trim() === "") {
      i += 1;
      continue;
    }
    throw new Error(`无法识别的补丁头：${boundText(header, 80)}`);
  }
  if (ops.length === 0) {
    throw new Error("补丁未包含任何文件操作。");
  }
  return ops;
}

function findSequenceIndices(
  haystack: readonly string[],
  needle: readonly string[],
  startAt: number,
  comparator: (a: string, b: string) => boolean,
  eof: boolean,
): number[] {
  if (needle.length === 0) return [eof ? haystack.length : startAt];
  if (eof) {
    const pos = haystack.length - needle.length;
    if (pos >= startAt && needle.every((n, idx) => comparator(haystack[pos + idx]!, n))) {
      return [pos];
    }
  }
  const found: number[] = [];
  for (let pos = startAt; pos <= haystack.length - needle.length; pos += 1) {
    let ok = true;
    for (let j = 0; j < needle.length; j += 1) {
      if (!comparator(haystack[pos + j]!, needle[j]!)) {
        ok = false;
        break;
      }
    }
    if (ok) found.push(pos);
  }
  return found;
}

function applyHunksToContent(relPath: string, original: string, hunks: readonly PatchHunk[]): string {
  const { lines, eol, trailingNewline } = splitLinesPreservingStyle(original);
  const working = [...lines];
  let cursor = 0;

  for (let hIdx = 0; hIdx < hunks.length; hIdx += 1) {
    const hunk = hunks[hIdx]!;
    let searchStart = cursor;
    if (hunk.contextHeader) {
      const headerPos = working.findIndex((line, idx) => idx >= cursor && line.trim() === hunk.contextHeader!.trim());
      if (headerPos !== -1) searchStart = headerPos;
    }
    const oldLines = hunk.lines.filter((l) => l.kind !== "add").map((l) => l.text);
    const newLines = hunk.lines.filter((l) => l.kind !== "remove").map((l) => l.text);

    // 1. Exact match from searchStart; 2. Exact match from 0; 3. Unique trimEnd match; 4. Unique trim match.
    let matches = findSequenceIndices(working, oldLines, searchStart, (a, b) => a === b, hunk.eof);
    if (matches.length === 0 && searchStart > 0) {
      matches = findSequenceIndices(working, oldLines, 0, (a, b) => a === b, hunk.eof);
    }
    if (matches.length === 0) {
      matches = findSequenceIndices(working, oldLines, searchStart, (a, b) => a.trimEnd() === b.trimEnd(), hunk.eof);
    }
    if (matches.length === 0) {
      matches = findSequenceIndices(working, oldLines, 0, (a, b) => a.trim() === b.trim(), hunk.eof);
    }
    if (matches.length === 0) {
      throw new Error(`文件 ${relPath} 的第 ${hIdx + 1} 个补丁块未匹配到原文，请重新读取核对上下文。`);
    }
    if (matches.length > 1) {
      throw new Error(`文件 ${relPath} 的第 ${hIdx + 1} 个补丁块命中 ${matches.length} 处，请增加上下文行使其唯一。`);
    }
    const at = matches[0]!;
    working.splice(at, oldLines.length, ...newLines);
    cursor = at + newLines.length;
  }

  const joined = working.join(eol);
  return working.length === 0 ? "" : (trailingNewline || original.length === 0 ? `${joined}${eol}` : joined);
}

export interface PreparedPatchFilePlan {
  action: "add" | "update" | "delete" | "move";
  relPath: string;
  absPath: string;
  rootDir: string;
  parts: string[];
  moveToRel?: string;
  moveToAbs?: string;
  moveToParts?: string[];
  before?: string;
  after?: string;
  existingMode?: number;
  linesAdded: number;
  linesRemoved: number;
}

export interface PreparedWorkspacePatch {
  plans: PreparedPatchFilePlan[];
  paths: string[];
  hasDelete: boolean;
  totalAdded: number;
  totalRemoved: number;
  summary: string;
}

export function prepareWorkspacePatch(root: string, rawPatch: string): PreparedWorkspacePatch {
  if (!rawPatch || Buffer.byteLength(rawPatch) > MAX_PATCH_BYTES) {
    throw new Error("补丁为空或超过 512 KiB 上限。");
  }
  const ops = parseCodexPatch(rawPatch);
  const plans: PreparedPatchFilePlan[] = [];
  const touched = new Set<string>();

  for (const op of ops) {
    if (op.kind === "add") {
      const target = resolveSafeWorkspacePath(root, op.path, { allowMissingLeaf: true, allowMissingParents: true });
      if (touched.has(target.relPath)) throw new Error(`补丁重复操作同一文件：${target.relPath}`);
      touched.add(target.relPath);
      if (lstatSync(target.absPath, { throwIfNoEntry: false })) {
        throw new Error(`Add File 目标已存在：${target.relPath}`);
      }
      const after = op.contentLines.length ? `${op.contentLines.join("\n")}\n` : "";
      plans.push({
        action: "add",
        relPath: target.relPath,
        absPath: target.absPath,
        rootDir: target.canonicalRootDir,
        parts: target.parts,
        after,
        linesAdded: op.contentLines.length,
        linesRemoved: 0,
      });
      continue;
    }

    if (op.kind === "delete") {
      const target = resolveSafeWorkspacePath(root, op.path);
      if (touched.has(target.relPath)) throw new Error(`补丁重复操作同一文件：${target.relPath}`);
      touched.add(target.relPath);
      const current = readUtf8FileStrict(target.absPath);
      const lineCount = current.content.length === 0 ? 0 : current.content.replace(/\r\n/g, "\n").split("\n").length;
      plans.push({
        action: "delete",
        relPath: target.relPath,
        absPath: target.absPath,
        rootDir: target.canonicalRootDir,
        parts: target.parts,
        before: current.content,
        linesAdded: 0,
        linesRemoved: lineCount,
      });
      continue;
    }

    const source = resolveSafeWorkspacePath(root, op.path);
    if (touched.has(source.relPath)) throw new Error(`补丁重复操作同一文件：${source.relPath}`);
    touched.add(source.relPath);
    const current = readUtf8FileStrict(source.absPath);
    const after = op.hunks.length > 0 ? applyHunksToContent(source.relPath, current.content, op.hunks) : current.content;
    const stats = computeLineChangeStats(current.content, after);

    if (op.moveTo) {
      const dest = resolveSafeWorkspacePath(root, op.moveTo, { allowMissingLeaf: true, allowMissingParents: true });
      if (dest.relPath !== source.relPath) {
        if (touched.has(dest.relPath)) throw new Error(`补丁重复操作同一目标文件：${dest.relPath}`);
        touched.add(dest.relPath);
        if (lstatSync(dest.absPath, { throwIfNoEntry: false })) {
          throw new Error(`Move to 目标已存在：${dest.relPath}`);
        }
      }
      plans.push({
        action: "move",
        relPath: source.relPath,
        absPath: source.absPath,
        rootDir: source.canonicalRootDir,
        parts: source.parts,
        moveToRel: dest.relPath,
        moveToAbs: dest.absPath,
        moveToParts: dest.parts,
        before: current.content,
        after,
        existingMode: current.mode,
        ...stats,
      });
    } else {
      plans.push({
        action: "update",
        relPath: source.relPath,
        absPath: source.absPath,
        rootDir: source.canonicalRootDir,
        parts: source.parts,
        before: current.content,
        after,
        existingMode: current.mode,
        ...stats,
      });
    }
  }

  const paths = plans.map((p) => (p.moveToRel ? `${p.relPath} -> ${p.moveToRel}` : p.relPath));
  const totalAdded = plans.reduce((acc, p) => acc + p.linesAdded, 0);
  const totalRemoved = plans.reduce((acc, p) => acc + p.linesRemoved, 0);
  const hasDelete = plans.some((p) => p.action === "delete");
  const summary = `${plans.length} 个文件（+${totalAdded} / -${totalRemoved}）：${paths.slice(0, 5).join(", ")}${paths.length > 5 ? " 等" : ""}`;
  return { plans, paths, hasDelete, totalAdded, totalRemoved, summary };
}

export function commitWorkspacePatch(prepared: PreparedWorkspacePatch) {
  // Re-verify preconditions immediately before mutating disk.
  for (const plan of prepared.plans) {
    if (plan.action === "add") {
      if (lstatSync(plan.absPath, { throwIfNoEntry: false })) {
        throw new Error(`文件已存在，中止补丁：${plan.relPath}`);
      }
    } else {
      const fresh = readUtf8FileStrict(plan.absPath);
      if (fresh.content !== plan.before) {
        throw new Error(`文件在补丁提交前已变化，请重新读取：${plan.relPath}`);
      }
      if (plan.action === "move" && plan.moveToAbs && plan.moveToAbs !== plan.absPath) {
        if (lstatSync(plan.moveToAbs, { throwIfNoEntry: false })) {
          throw new Error(`移动目标已存在，中止补丁：${plan.moveToRel}`);
        }
      }
    }
  }

  const results: Array<{
    path: string;
    action: "add" | "update" | "delete" | "move";
    moveTo?: string;
    linesAdded: number;
    linesRemoved: number;
    hash?: string;
  }> = [];

  for (const plan of prepared.plans) {
    if (plan.action === "add") {
      ensureSafeParentDirs(plan.rootDir, plan.parts);
      const written = atomicWriteUtf8(plan.absPath, plan.after ?? "");
      results.push({
        path: plan.relPath,
        action: "add",
        linesAdded: plan.linesAdded,
        linesRemoved: 0,
        hash: written.hash,
      });
    } else if (plan.action === "delete") {
      unlinkSync(plan.absPath);
      results.push({
        path: plan.relPath,
        action: "delete",
        linesAdded: 0,
        linesRemoved: plan.linesRemoved,
      });
    } else if (plan.action === "move" && plan.moveToAbs && plan.moveToParts) {
      ensureSafeParentDirs(plan.rootDir, plan.moveToParts);
      const written = atomicWriteUtf8(plan.moveToAbs, plan.after ?? "", plan.existingMode);
      if (plan.moveToAbs !== plan.absPath) {
        unlinkSync(plan.absPath);
      }
      results.push({
        path: plan.relPath,
        action: "move",
        moveTo: plan.moveToRel,
        linesAdded: plan.linesAdded,
        linesRemoved: plan.linesRemoved,
        hash: written.hash,
      });
    } else {
      const written = atomicWriteUtf8(plan.absPath, plan.after ?? "", plan.existingMode);
      results.push({
        path: plan.relPath,
        action: "update",
        linesAdded: plan.linesAdded,
        linesRemoved: plan.linesRemoved,
        hash: written.hash,
      });
    }
  }

  return {
    ok: true,
    files: results,
    totalAdded: prepared.totalAdded,
    totalRemoved: prepared.totalRemoved,
  };
}

export function workspaceUpdatePlan(args: Record<string, unknown>) {
  if (!Array.isArray(args.items) || args.items.length === 0 || args.items.length > 30) {
    throw new Error("items 必须为包含 1–30 个步骤的数组。");
  }
  const allowedStatuses = new Set(["pending", "in_progress", "completed", "blocked", "skipped"]);
  const items: Array<{
    step: string;
    status: "pending" | "in_progress" | "completed" | "blocked" | "skipped";
    note?: string;
  }> = [];
  for (const raw of args.items) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("每个计划步骤必须为对象。");
    }
    const rec = raw as Record<string, unknown>;
    const step = typeof rec.step === "string" ? rec.step.trim() : "";
    const status = typeof rec.status === "string" ? rec.status.trim() : "";
    if (!step || step.length > 240 || !allowedStatuses.has(status)) {
      throw new Error("计划步骤需提供有效 step 与 status（pending | in_progress | completed | blocked | skipped）。");
    }
    const rawNote = typeof rec.note === "string" ? rec.note.trim() : "";
    const note = rawNote ? boundText(rawNote.replace(/\s+/g, " "), 200) : undefined;
    items.push({
      step,
      status: status as "pending" | "in_progress" | "completed" | "blocked" | "skipped",
      ...(note ? { note } : {}),
    });
  }
  const title = typeof args.title === "string" && args.title.trim()
    ? boundText(args.title.trim().replace(/\s+/g, " "), 120)
    : undefined;
  const explanation = typeof args.explanation === "string" && args.explanation.trim()
    ? boundText(args.explanation.trim(), 400)
    : undefined;
  const linkedDocKey = typeof args.linkedDocKey === "string" && args.linkedDocKey.trim()
    ? args.linkedDocKey.trim()
    : undefined;
  const linkedDocId = typeof args.linkedDocId === "string" && args.linkedDocId.trim()
    ? args.linkedDocId.trim()
    : undefined;
  const completed = items.filter((i) => i.status === "completed").length;
  const inProgress = items.find((i) => i.status === "in_progress")?.step;
  const remaining = items.filter((i) => i.status === "pending" || i.status === "blocked").length;
  const summaryParts = [`${completed}/${items.length} 已完成`];
  if (inProgress) summaryParts.push(`进行中：${inProgress}`);
  if (remaining > 0) summaryParts.push(`剩余 ${remaining} 步`);
  return {
    ok: true,
    ...(title ? { title } : {}),
    ...(explanation ? { explanation } : {}),
    ...(linkedDocKey ? { linkedDocKey } : {}),
    ...(linkedDocId ? { linkedDocId } : {}),
    items,
    summary: `${completed}/${items.length} 已完成`,
    progressSummary: summaryParts.join("｜"),
  };
}
