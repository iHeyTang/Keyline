import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, posix, relative } from "node:path";
import { promisify } from "node:util";
import type {
  CuratedSkillRepo,
  RemoteSkillBrowseResult,
  RemoteSkillCatalogEntry,
  SkillBatchSyncResult,
  SkillSyncLocalConflict,
  SkillUpdateCheckResult,
} from "./protocol.ts";
import {
  computeSkillPackageContentHash,
  parseSkillFrontmatterPreview,
  type AgentSkill,
  type SkillStore,
  type SkillUpstreamSourceInput,
} from "./skills.ts";

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const DEFAULT_AUTO_CHECK_COOLDOWN_MS = 30 * 60 * 1000;
const CACHE_FETCH_REUSE_MS = 20_000;

export const CURATED_SKILL_REPOS: readonly CuratedSkillRepo[] = [
  {
    id: "anthropic-official",
    label: "Anthropic 官方",
    repoSlug: "anthropics/skills",
    repoUrl: "https://github.com/anthropics/skills",
    ref: "main",
    skillsRoot: "skills",
    description: "Anthropic 官方技能库：办公文档套件（PDF/DOCX/PPTX/XLSX）、前端设计、文档协作与技能构建器",
    license: "Apache-2.0 / 详见各技能 LICENSE",
  },
  {
    id: "obra-superpowers",
    label: "Superpowers 研发",
    repoSlug: "obra/superpowers",
    repoUrl: "https://github.com/obra/superpowers",
    ref: "main",
    skillsRoot: "skills",
    description: "软件工程最佳实践：系统排错、代码审查、方案拆解、TDD 与交付前验证工作流",
    license: "MIT",
  },
  {
    id: "openai-curated",
    label: "OpenAI 精选",
    repoSlug: "openai/skills",
    repoUrl: "https://github.com/openai/skills",
    ref: "main",
    skillsRoot: "skills/.curated",
    description: "OpenAI 官方精选目录：安全审计、Playwright 自动化、GitHub CI 修复、Figma 与 Notion 协作",
    license: "Apache-2.0 / 详见各技能 LICENSE",
  },
  {
    id: "vercel-agent-skills",
    label: "Vercel 前端",
    repoSlug: "vercel-labs/agent-skills",
    repoUrl: "https://github.com/vercel-labs/agent-skills",
    ref: "main",
    skillsRoot: "skills",
    description: "Vercel Labs 官方前端与文案规范：React 最佳实践、Web 设计指南、组件模式与写作规范",
    license: "MIT",
  },
];

export interface ParsedGitSkillLocation {
  kind: "github" | "git";
  repoUrl: string;
  repoSlug?: string;
  ref?: string;
  subpath?: string;
}

const VALID_REF_RE = /^[A-Za-z0-9._/-]{1,128}$/;
const GITHUB_SLUG_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;

function sanitizeSubpath(raw?: string): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (!cleaned) return undefined;
  const segments = cleaned.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === ".." || seg.startsWith("-"))) {
    throw new Error("仓库子路径包含非法目录段。");
  }
  const normalized = posix.normalize(cleaned);
  if (normalized === "." || normalized.startsWith("..")) {
    throw new Error("仓库子路径不合法。");
  }
  // If user pasted a direct link to SKILL.md, resolve to its containing skill folder
  if (segments[segments.length - 1]!.toLowerCase() === "skill.md") {
    const parent = posix.dirname(normalized);
    return parent === "." ? "" : parent;
  }
  return normalized;
}

function validateRef(ref?: string): string | undefined {
  if (!ref) return undefined;
  const trimmed = ref.trim();
  if (!trimmed) return undefined;
  if (!VALID_REF_RE.test(trimmed) || trimmed.startsWith("-") || trimmed.includes("..")) {
    throw new Error("Git 分支或标签名格式无效。");
  }
  return trimmed;
}

/**
 * Parses GitHub URLs, `owner/repo` shorthands, or generic HTTPS/SSH Git URLs safely.
 */
export function parseGitSkillLocation(
  rawInput: string,
  options?: { allowFileScheme?: boolean },
): ParsedGitSkillLocation {
  const raw = rawInput.trim();
  if (!raw || raw.length > 1024 || /[\u0000-\u001f\u007f\s]/u.test(raw)) {
    throw new Error("请输入有效的 GitHub 地址或 owner/repo（例如 anthropics/skills）。");
  }
  if (raw.startsWith("-")) {
    throw new Error("不支持以连字符开头的仓库地址。");
  }
  if (/(?:^|\/)\.\.(?:\/|$)|%2e%2e/i.test(raw)) {
    throw new Error("仓库地址包含非法相对目录段（..）。");
  }

  if (options?.allowFileScheme && /^file:\/\//i.test(raw)) {
    return { kind: "git", repoUrl: raw };
  }

  // Case 1: Full HTTPS URL (GitHub or generic Git)
  if (/^https:\/\//i.test(raw)) {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error("仓库 URL 格式无效。");
    }
    if (parsed.protocol !== "https:") {
      throw new Error("仅支持 HTTPS 或 SSH Git 仓库地址。");
    }
    const host = parsed.hostname.toLowerCase();
    const pathSegments = parsed.pathname.split("/").filter(Boolean);

    if (host === "github.com" || host === "www.github.com") {
      if (pathSegments.length < 2) {
        throw new Error("请输入完整的 GitHub 仓库路径（如 https://github.com/owner/repo）。");
      }
      const owner = pathSegments[0]!;
      const repo = pathSegments[1]!.replace(/\.git$/i, "");
      if (!GITHUB_SLUG_RE.test(`${owner}/${repo}`)) {
        throw new Error("GitHub 仓库名称无效。");
      }
      const repoSlug = `${owner}/${repo}`;
      const repoUrl = `https://github.com/${repoSlug}`;

      // https://github.com/owner/repo/tree/<ref>/<subpath...>
      // https://github.com/owner/repo/blob/<ref>/<subpath...>/SKILL.md
      if (pathSegments.length >= 4 && (pathSegments[2] === "tree" || pathSegments[2] === "blob")) {
        const ref = validateRef(decodeURIComponent(pathSegments[3]!));
        const subRaw = pathSegments.slice(4).map((s) => decodeURIComponent(s)).join("/");
        const subpath = sanitizeSubpath(subRaw);
        return { kind: "github", repoUrl, repoSlug, ref, subpath };
      }
      return { kind: "github", repoUrl, repoSlug };
    }

    // Generic HTTPS Git URL (GitLab / Gitee / self-hosted)
    const cleanUrl = `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
    return { kind: "git", repoUrl: cleanUrl };
  }

  // Case 2: SSH Git URL (git@github.com:owner/repo.git)
  const sshMatch = raw.match(/^git@([A-Za-z0-9.-]+):([A-Za-z0-9_./-]+?)(?:\.git)?$/);
  if (sshMatch) {
    const host = sshMatch[1]!.toLowerCase();
    const repoPath = sshMatch[2]!;
    if (host === "github.com" && GITHUB_SLUG_RE.test(repoPath)) {
      return {
        kind: "github",
        repoUrl: `git@github.com:${repoPath}.git`,
        repoSlug: repoPath,
      };
    }
    return { kind: "git", repoUrl: raw };
  }

  // Reject unsafe schemes like file://, http://, ext::, etc.
  if (raw.includes("://") || raw.includes("::")) {
    throw new Error("出于安全限制，仅支持 https:// 或 git@... 格式的远程仓库地址。");
  }

  // Case 3: GitHub shorthand: owner/repo, owner/repo@ref, owner/repo/skills/foo
  const [pathPart, refPart] = raw.split("@", 2);
  const parts = pathPart!.split("/").filter(Boolean);
  if (parts.length < 2) {
    throw new Error("请输入 owner/repo 或完整的 GitHub 链接。");
  }
  const owner = parts[0]!;
  const repo = parts[1]!.replace(/\.git$/i, "");
  if (!GITHUB_SLUG_RE.test(`${owner}/${repo}`)) {
    throw new Error("GitHub 仓库标识格式无效。");
  }
  const repoSlug = `${owner}/${repo}`;
  const ref = validateRef(refPart);
  const subpath = parts.length > 2 ? sanitizeSubpath(parts.slice(2).join("/")) : undefined;
  return {
    kind: "github",
    repoUrl: `https://github.com/${repoSlug}`,
    repoSlug,
    ref,
    subpath,
  };
}

function normalizeCloneUrl(repoUrl: string): string {
  if (/^https:\/\/github\.com\/[^/]+\/[^/]+$/i.test(repoUrl)) {
    return `${repoUrl}.git`;
  }
  return repoUrl;
}

function cacheDirKey(repoUrl: string): string {
  const normalized = normalizeCloneUrl(repoUrl).toLowerCase();
  const digest = createHash("sha256").update(normalized).digest("hex").slice(0, 12);
  const tail = normalized.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(-40);
  return `${tail || "repo"}-${digest}.git`;
}

async function runGit(args: string[], options?: { cwd?: string; timeoutMs?: number }): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd: options?.cwd,
      timeout: options?.timeoutMs ?? GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GCM_INTERACTIVE: "never",
      },
    });
    return stdout;
  } catch (err) {
    const e = err as { code?: string; stderr?: string; message?: string };
    if (e.code === "ENOENT") {
      throw new Error("未检测到本机 git 命令，无法从 GitHub 同步技能。请先安装 Xcode Command Line Tools 或 Git。");
    }
    const detail = (e.stderr || e.message || "").trim().split("\n").slice(-3).join(" ").trim();
    throw new Error(detail ? `Git 操作失败：${detail}` : "Git 操作失败，请检查网络连接或仓库地址。");
  }
}

/**
 * Reads multiple git object blobs in a single `git cat-file --batch` invocation for speed.
 */
async function readGitBlobsBatch(cacheDir: string, objectIds: readonly string[]): Promise<Map<string, Buffer>> {
  const results = new Map<string, Buffer>();
  if (objectIds.length === 0) return results;

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("git", ["--git-dir", cacheDir, "cat-file", "--batch"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    const chunks: Buffer[] = [];
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectPromise(new Error("读取远程仓库 SKILL.md 超时。"));
    }, GIT_TIMEOUT_MS);

    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("error", (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        rejectPromise(new Error(stderr.trim() || "无法批量读取远程仓库文件内容。"));
        return;
      }
      const buf = Buffer.concat(chunks);
      let cursor = 0;
      let idx = 0;
      while (cursor < buf.length && idx < objectIds.length) {
        const nl = buf.indexOf(0x0a, cursor);
        if (nl === -1) break;
        const header = buf.subarray(cursor, nl).toString("utf8");
        cursor = nl + 1;
        const oid = objectIds[idx++]!;
        if (header.endsWith(" missing")) continue;
        const parts = header.split(" ");
        const size = Number.parseInt(parts[2] ?? "", 10);
        if (!Number.isFinite(size) || size < 0 || cursor + size > buf.length) break;
        results.set(oid, buf.subarray(cursor, cursor + size));
        cursor += size + 1; // skip trailing LF after blob payload
      }
      resolvePromise(results);
    });

    child.stdin.write(objectIds.join("\n") + "\n");
    child.stdin.end();
  });
}

async function extractGitArchiveSubpath(
  cacheDir: string,
  refSpec: string,
  subpath: string,
  destDir: string,
): Promise<string> {
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  const tarPath = join(destDir, ".archive.tar");
  const args = ["--git-dir", cacheDir, "archive", "--format=tar", "-o", tarPath, refSpec];
  if (subpath) args.push("--", subpath);
  await runGit(args);
  try {
    await execFileAsync("tar", ["-xf", tarPath, "-C", destDir], { timeout: GIT_TIMEOUT_MS });
  } finally {
    rmSync(tarPath, { force: true });
  }
  const targetDir = subpath ? join(destDir, ...subpath.split("/")) : destDir;
  if (!existsSync(targetDir)) {
    throw new Error(`仓库中未找到指定技能目录：${subpath || "/"}`);
  }
  return targetDir;
}

export class SkillSyncService {
  private readonly repoLocks = new Map<string, Promise<unknown>>();
  private readonly lastRepoFetch = new Map<string, number>();
  private readonly allowFileScheme: boolean;

  constructor(
    private readonly store: SkillStore,
    private readonly cacheRootDir: string,
    options?: { allowFileScheme?: boolean },
  ) {
    this.allowFileScheme = options?.allowFileScheme === true;
  }

  listCuratedRepos(): CuratedSkillRepo[] {
    return CURATED_SKILL_REPOS.map((repo) => ({ ...repo }));
  }

  private async withRepoLock<T>(key: string, task: () => Promise<T>): Promise<T> {
    const prev = this.repoLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    const next = prev.catch(() => {}).then(() => gate);
    this.repoLocks.set(key, next);
    await prev.catch(() => {});
    try {
      return await task();
    } finally {
      release();
      if (this.repoLocks.get(key) === next) {
        this.repoLocks.delete(key);
      }
    }
  }

  /**
   * Ensures a lightweight blobless bare Git cache exists for `repoUrl` and resolves the requested ref.
   * Uses pure Git Smart HTTP/SSH (zero `api.github.com` 60/hr rate limit).
   */
  private async ensureRepoCache(
    repoUrl: string,
    requestedRef?: string,
    options?: { forceFetch?: boolean },
  ): Promise<{ cacheDir: string; ref: string; refSpec: string }> {
    const cloneUrl = normalizeCloneUrl(repoUrl);
    const key = cacheDirKey(repoUrl);
    const cacheDir = join(this.cacheRootDir, key);

    return this.withRepoLock(key, async () => {
      mkdirSync(this.cacheRootDir, { recursive: true, mode: 0o700 });
      const now = Date.now();
      const cacheExists = existsSync(join(cacheDir, "HEAD"));

      if (!cacheExists) {
        rmSync(cacheDir, { recursive: true, force: true });
        await runGit(["clone", "--bare", "--filter=blob:none", "--", cloneUrl, cacheDir]);
        this.lastRepoFetch.set(key, Date.now());
      } else {
        const lastFetched = this.lastRepoFetch.get(key) ?? 0;
        if (options?.forceFetch || now - lastFetched > CACHE_FETCH_REUSE_MS) {
          if (requestedRef) {
            await runGit([
              "--git-dir", cacheDir, "fetch", "--filter=blob:none", "--prune", "--",
              "origin", `+refs/heads/${requestedRef}:refs/heads/${requestedRef}`,
            ]).catch(async () => {
              // Fallback for tags or arbitrary refs
              await runGit([
                "--git-dir", cacheDir, "fetch", "--filter=blob:none", "--prune", "--",
                "origin", requestedRef,
              ]);
            });
          } else {
            await runGit([
              "--git-dir", cacheDir, "fetch", "--filter=blob:none", "--prune", "--",
              "origin", "+refs/heads/*:refs/heads/*",
            ]);
          }
          this.lastRepoFetch.set(key, Date.now());
        }
      }

      let resolvedRef = requestedRef;
      if (!resolvedRef) {
        try {
          const sym = (await runGit(["--git-dir", cacheDir, "symbolic-ref", "--short", "HEAD"])).trim();
          resolvedRef = sym || "main";
        } catch {
          resolvedRef = "main";
        }
      }

      // Resolve refSpec cleanly (branch name, FETCH_HEAD, or HEAD)
      let refSpec = resolvedRef;
      try {
        await runGit(["--git-dir", cacheDir, "rev-parse", "--verify", `${resolvedRef}^{commit}`]);
      } catch {
        try {
          await runGit(["--git-dir", cacheDir, "rev-parse", "--verify", "FETCH_HEAD^{commit}"]);
          refSpec = "FETCH_HEAD";
        } catch {
          refSpec = "HEAD";
        }
      }

      return { cacheDir, ref: resolvedRef, refSpec };
    });
  }

  /**
   * Lists all Agent Skills inside a GitHub/Git repository (or subpath) with exact directory Tree SHAs
   * and live install/update status relative to Keyline's local SkillStore.
   */
  async browseRemoteSkills(
    rawRepoInput: string,
    options?: { ref?: string; subpath?: string; forceRefresh?: boolean },
  ): Promise<RemoteSkillBrowseResult> {
    const parsed = parseGitSkillLocation(rawRepoInput, { allowFileScheme: this.allowFileScheme });
    const requestedRef = validateRef(options?.ref) ?? parsed.ref;
    const requestedSubpath = sanitizeSubpath(options?.subpath) ?? parsed.subpath;
    const { cacheDir, ref, refSpec } = await this.ensureRepoCache(parsed.repoUrl, requestedRef, {
      forceFetch: options?.forceRefresh !== false,
    });

    const lsArgs = ["--git-dir", cacheDir, "ls-tree", "-r", "-z", refSpec];
    if (requestedSubpath) lsArgs.push("--", requestedSubpath);
    const rawTree = await runGit(lsArgs);

    const skillDocs: { skillDir: string; blobOid: string }[] = [];
    for (const entry of rawTree.split("\0")) {
      if (!entry) continue;
      const tabIdx = entry.indexOf("\t");
      if (tabIdx === -1) continue;
      const meta = entry.slice(0, tabIdx).split(" ");
      const filePath = entry.slice(tabIdx + 1);
      if (meta[1] !== "blob") continue;
      const base = basename(filePath).toLowerCase();
      if (base !== "skill.md") continue;
      const segs = filePath.split("/");
      if (segs.some((seg) => seg === "node_modules" || seg === ".git" || seg === "dist" || seg === "build")) {
        continue;
      }
      const dir = dirname(filePath);
      const skillDir = dir === "." ? "" : dir.replaceAll("\\", "/");
      skillDocs.push({ skillDir, blobOid: meta[2]! });
    }

    if (skillDocs.length === 0) {
      return {
        ...(parsed.repoSlug ? { repoSlug: parsed.repoSlug } : {}),
        repoUrl: parsed.repoUrl,
        ref,
        skillsRoot: requestedSubpath ?? "",
        items: [],
      };
    }

    // Batch-read all SKILL.md blobs in 1 single git call
    const blobs = await readGitBlobsBatch(cacheDir, skillDocs.map((d) => d.blobOid));

    // Resolve directory Tree SHAs in batch via ls-tree for parent directories
    const treeShaByDir = new Map<string, string>();
    const parentDirs = new Set<string>();
    for (const doc of skillDocs) {
      if (!doc.skillDir) {
        const rootTree = (await runGit(["--git-dir", cacheDir, "rev-parse", `${refSpec}^{tree}`])).trim();
        treeShaByDir.set("", rootTree);
      } else {
        const parent = posix.dirname(doc.skillDir);
        parentDirs.add(parent === "." ? "" : parent);
      }
    }
    for (const parent of parentDirs) {
      try {
        const out = await runGit([
          "--git-dir", cacheDir, "ls-tree", "-z",
          parent ? `${refSpec}:${parent}` : refSpec,
        ]);
        for (const line of out.split("\0")) {
          if (!line) continue;
          const tab = line.indexOf("\t");
          if (tab === -1) continue;
          const meta = line.slice(0, tab).split(" ");
          const name = line.slice(tab + 1);
          if (meta[1] !== "tree") continue;
          const full = parent ? `${parent}/${name}` : name;
          treeShaByDir.set(full, meta[2]!);
        }
      } catch { /* ignore */ }
    }

    const installedSkills = new Map(this.store.list().map((s) => [s.id, s]));
    const items: RemoteSkillCatalogEntry[] = [];
    const seenIds = new Set<string>();

    for (const doc of skillDocs) {
      const rawBuf = blobs.get(doc.blobOid);
      if (!rawBuf) continue;
      const preview = parseSkillFrontmatterPreview(rawBuf.toString("utf8"));
      if (!preview || seenIds.has(preview.id)) continue;
      seenIds.add(preview.id);
      const treeSha = treeShaByDir.get(doc.skillDir) ?? doc.blobOid;
      const localSkill = installedSkills.get(preview.id);
      const installed = Boolean(localSkill);
      const sameSource = Boolean(
        localSkill?.upstream
        && normalizeCloneUrl(localSkill.upstream.repoUrl).toLowerCase() === normalizeCloneUrl(parsed.repoUrl).toLowerCase()
        && localSkill.upstream.subpath === doc.skillDir,
      );
      const updateAvailable = Boolean(
        sameSource && localSkill?.upstream && localSkill.upstream.installedTreeSha !== treeSha,
      );

      items.push({
        id: preview.id,
        name: preview.name,
        description: preview.description,
        ...(parsed.repoSlug ? { repoSlug: parsed.repoSlug } : {}),
        repoUrl: parsed.repoUrl,
        ref,
        subpath: doc.skillDir,
        treeSha,
        ...(preview.license ? { license: preview.license } : {}),
        installed,
        updateAvailable,
        ...(sameSource && localSkill?.upstream?.localModified ? { localModified: true } : {}),
      });
    }

    items.sort((a, b) => a.name.localeCompare(b.name, "zh-CN") || a.id.localeCompare(b.id));

    return {
      ...(parsed.repoSlug ? { repoSlug: parsed.repoSlug } : {}),
      repoUrl: parsed.repoUrl,
      ref,
      skillsRoot: requestedSubpath ?? "",
      items,
    };
  }

  /**
   * Installs or updates a single skill folder package from a GitHub/Git repository and records its
   * exact Git Tree SHA, Commit SHA, and local content digest for future update checks.
   */
  async installFromRemote(input: {
    repoUrl: string;
    ref?: string;
    subpath?: string;
    replace?: boolean;
    license?: string;
    bundledPreset?: boolean;
  }): Promise<AgentSkill | { conflict: { id: string; name: string } }> {
    const parsed = parseGitSkillLocation(input.repoUrl, { allowFileScheme: this.allowFileScheme });
    const requestedRef = validateRef(input.ref) ?? parsed.ref;
    const subpath = sanitizeSubpath(input.subpath) ?? parsed.subpath ?? "";

    const { cacheDir, ref, refSpec } = await this.ensureRepoCache(parsed.repoUrl, requestedRef, {
      forceFetch: true,
    });

    const treeExpr = subpath ? `${refSpec}:${subpath}` : `${refSpec}^{tree}`;
    let treeSha: string;
    try {
      treeSha = (await runGit(["--git-dir", cacheDir, "rev-parse", "--verify", treeExpr])).trim();
    } catch {
      throw new Error(`远程仓库中找不到指定目录：${subpath || "/"}`);
    }

    const logArgs = ["--git-dir", cacheDir, "log", "-1", "--format=%H%x1f%cI%x1f%s", refSpec];
    if (subpath) logArgs.push("--", subpath);
    const logOut = (await runGit(logArgs)).trim();
    const [commitSha = "", updatedAt = "", commitMessage = ""] = logOut.split("\x1f");

    const stageRoot = mkdtempSync(join(tmpdir(), "keyline-git-skill-"));
    try {
      const extractedDir = await extractGitArchiveSubpath(cacheDir, refSpec, subpath, stageRoot);
      const imported = this.store.importDirectory(extractedDir, input.replace ?? false);
      if ("conflict" in imported) return imported;

      const contentHash = imported.packageDir
        ? computeSkillPackageContentHash(imported.packageDir)
        : "";
      this.store.setUpstreamSource(imported.id, {
        kind: parsed.kind,
        repoUrl: parsed.repoUrl,
        repoSlug: parsed.repoSlug,
        ref,
        subpath,
        installedTreeSha: treeSha,
        installedCommitSha: commitSha,
        installedCommitMessage: commitMessage || undefined,
        installedUpdatedAt: updatedAt || undefined,
        installedContentHash: contentHash,
        installedAt: Date.now(),
        license: input.license,
        bundledPreset: input.bundledPreset,
      });

      return this.store.get(imported.id) ?? imported;
    } finally {
      rmSync(stageRoot, { recursive: true, force: true });
    }
  }

  /**
   * Checks upstream Git repos for all tracked skills (deduplicated per repo/ref) using exact
   * subdirectory Tree SHAs so unrelated changes in a monorepo never cause false positives.
   */
  async checkForUpdates(options?: {
    ids?: readonly string[];
    force?: boolean;
    minIntervalMs?: number;
  }): Promise<SkillUpdateCheckResult> {
    const now = Date.now();
    const force = options?.force === true;
    const cooldown = options?.minIntervalMs ?? DEFAULT_AUTO_CHECK_COOLDOWN_MS;
    const idFilter = options?.ids?.length ? new Set(options.ids) : null;

    const sources = this.store.listUpstreamSources();
    const groups = new Map<string, { repoUrl: string; ref: string; skillIds: string[] }>();
    let skippedCount = 0;

    for (const [skillId, source] of sources.entries()) {
      if (idFilter && !idFilter.has(skillId)) continue;
      if (!force && source.lastCheckedAt && now - source.lastCheckedAt < cooldown) {
        skippedCount += 1;
        continue;
      }
      const groupKey = `${normalizeCloneUrl(source.repoUrl).toLowerCase()}@@${source.ref}`;
      const existing = groups.get(groupKey);
      if (existing) {
        existing.skillIds.push(skillId);
      } else {
        groups.set(groupKey, { repoUrl: source.repoUrl, ref: source.ref, skillIds: [skillId] });
      }
    }

    let checkedCount = 0;
    const errors: { repoUrl: string; error: string }[] = [];

    for (const group of groups.values()) {
      try {
        const { cacheDir, refSpec } = await this.ensureRepoCache(group.repoUrl, group.ref, {
          forceFetch: true,
        });
        for (const skillId of group.skillIds) {
          const source = sources.get(skillId);
          if (!source) continue;
          checkedCount += 1;
          try {
            const treeExpr = source.subpath ? `${refSpec}:${source.subpath}` : `${refSpec}^{tree}`;
            const upstreamTreeSha = (await runGit(["--git-dir", cacheDir, "rev-parse", "--verify", treeExpr])).trim();
            if (upstreamTreeSha !== source.installedTreeSha) {
              const logArgs = ["--git-dir", cacheDir, "log", "-1", "--format=%H%x1f%cI%x1f%s", refSpec];
              if (source.subpath) logArgs.push("--", source.subpath);
              const logOut = (await runGit(logArgs)).trim();
              const [commitSha = "", updatedAt = "", commitMessage = ""] = logOut.split("\x1f");
              this.store.updateUpstreamCheck(skillId, {
                upstreamTreeSha,
                upstreamCommitSha: commitSha || undefined,
                upstreamCommitMessage: commitMessage || undefined,
                upstreamUpdatedAt: updatedAt || undefined,
                lastCheckedAt: now,
                lastCheckError: null,
              });
            } else {
              this.store.updateUpstreamCheck(skillId, {
                upstreamTreeSha,
                lastCheckedAt: now,
                lastCheckError: null,
              });
            }
          } catch (skillErr) {
            const msg = skillErr instanceof Error ? skillErr.message : String(skillErr);
            this.store.updateUpstreamCheck(skillId, {
              lastCheckedAt: now,
              lastCheckError: msg,
            });
          }
        }
      } catch (repoErr) {
        const msg = repoErr instanceof Error ? repoErr.message : String(repoErr);
        errors.push({ repoUrl: group.repoUrl, error: msg });
        for (const skillId of group.skillIds) {
          checkedCount += 1;
          this.store.updateUpstreamCheck(skillId, {
            lastCheckedAt: now,
            lastCheckError: msg,
          });
        }
      }
    }

    const updatedSources = this.store.listUpstreamSources();
    const outdatedIds = [...updatedSources.entries()]
      .filter(([, s]) => s.updateAvailable)
      .map(([id]) => id);

    return {
      checkedCount,
      skippedCount,
      outdatedIds,
      errors,
      checkedAt: now,
    };
  }

  /**
   * Syncs a single skill from its recorded upstream GitHub/Git source.
   * Refuses to overwrite local edits unless `forceOverwriteLocal` is explicitly true.
   */
  async syncSkillFromUpstream(
    id: string,
    options?: { forceOverwriteLocal?: boolean },
  ): Promise<AgentSkill | SkillSyncLocalConflict> {
    const skill = this.store.get(id);
    if (!skill) throw new Error("没有找到这个技能。");
    const upstream = skill.upstream;
    if (!upstream) throw new Error("该技能未关联 GitHub / Git 上游仓库，无法自动同步。");

    if (upstream.localModified && !options?.forceOverwriteLocal) {
      return {
        localConflict: {
          id: skill.id,
          name: skill.name,
          upstreamCommitMessage: upstream.upstreamCommitMessage,
          upstreamUpdatedAt: upstream.upstreamUpdatedAt,
        },
      };
    }

    const synced = await this.installFromRemote({
      repoUrl: upstream.repoUrl,
      ref: upstream.ref,
      subpath: upstream.subpath,
      replace: true,
      license: upstream.license,
      bundledPreset: upstream.bundledPreset,
    });
    if ("conflict" in synced) {
      throw new Error("同步技能时发生标识冲突。");
    }
    return synced;
  }

  /**
   * One-click batch sync for all outdated skills that do NOT have conflicting local modifications.
   */
  async syncAllOutdatedSkills(): Promise<SkillBatchSyncResult> {
    const skills = this.store.list();
    const updatedIds: string[] = [];
    const skippedLocalModified: { id: string; name: string }[] = [];
    const errors: { id: string; error: string }[] = [];

    for (const skill of skills) {
      if (!skill.upstream?.updateAvailable) continue;
      if (skill.upstream.localModified) {
        skippedLocalModified.push({ id: skill.id, name: skill.name });
        continue;
      }
      try {
        const res = await this.syncSkillFromUpstream(skill.id, { forceOverwriteLocal: false });
        if ("localConflict" in res) {
          skippedLocalModified.push({ id: skill.id, name: skill.name });
        } else {
          updatedIds.push(res.id);
        }
      } catch (err) {
        errors.push({ id: skill.id, error: err instanceof Error ? err.message : String(err) });
      }
    }

    return { updatedIds, skippedLocalModified, errors };
  }

  /**
   * Automatically recognizes if a locally imported skill folder originated from GitHub / Git:
   * 1. Embedded `.keyline-source.json`
   * 2. Folder (or symlink target) inside a Git clone with a remote `origin`
   * 3. Vercel `skills` CLI lockfile (`~/.agents/.skill-lock.json` or sibling `.skill-lock.json`)
   */
  async detectLocalGitProvenance(
    skillId: string,
    sourceDir: string,
    installedPackageDir: string,
  ): Promise<SkillUpstreamSourceInput | null> {
    if (!sourceDir || !existsSync(sourceDir)) return null;
    const contentHash = computeSkillPackageContentHash(installedPackageDir);

    // 1. Embedded .keyline-source.json
    const sourceJsonPath = join(sourceDir, ".keyline-source.json");
    if (existsSync(sourceJsonPath)) {
      try {
        const raw = JSON.parse(readFileSync(sourceJsonPath, "utf8")) as Record<string, unknown>;
        if (typeof raw.repoUrl === "string" && typeof raw.installedTreeSha === "string") {
          const parsed = parseGitSkillLocation(raw.repoUrl, { allowFileScheme: this.allowFileScheme });
          return {
            kind: parsed.kind,
            repoUrl: parsed.repoUrl,
            repoSlug: parsed.repoSlug,
            ref: typeof raw.ref === "string" && raw.ref.trim() ? raw.ref.trim() : "main",
            subpath: typeof raw.subpath === "string" ? raw.subpath : "",
            installedTreeSha: raw.installedTreeSha,
            installedCommitSha: typeof raw.installedCommitSha === "string" ? raw.installedCommitSha : raw.installedTreeSha,
            installedContentHash: contentHash,
            license: typeof raw.license === "string" ? raw.license : undefined,
          };
        }
      } catch { /* fallback to git detection */ }
    }

    // 2. Folder (or symlink target) sits inside a Git repository with an origin remote
    try {
      const realDir = realpathSync(sourceDir);
      const repoRoot = (await runGit(["-C", realDir, "rev-parse", "--show-toplevel"], { timeoutMs: 5_000 })).trim();
      if (repoRoot) {
        const originUrl = (await runGit(["-C", realDir, "remote", "get-url", "origin"], { timeoutMs: 5_000 })).trim();
        if (originUrl) {
          const parsed = parseGitSkillLocation(originUrl, { allowFileScheme: this.allowFileScheme });
          let branch = "main";
          try {
            const sym = (await runGit(["-C", realDir, "symbolic-ref", "--short", "HEAD"], { timeoutMs: 5_000 })).trim();
            if (sym) branch = sym;
          } catch {
            // Detached HEAD fallback
          }
          const relRaw = relative(realpathSync(repoRoot), realDir).replaceAll("\\", "/");
          const subpath = relRaw === "." ? "" : relRaw.replace(/^\/+|\/+$/g, "");
          const treeExpr = subpath ? `HEAD:${subpath}` : "HEAD^{tree}";
          const treeSha = (await runGit(["-C", realDir, "rev-parse", "--verify", treeExpr], { timeoutMs: 5_000 })).trim();
          const logArgs = ["-C", realDir, "log", "-1", "--format=%H%x1f%cI%x1f%s", "HEAD"];
          if (subpath) logArgs.push("--", subpath);
          const logOut = (await runGit(logArgs, { timeoutMs: 5_000 })).trim();
          const [commitSha = treeSha, updatedAt = "", commitMessage = ""] = logOut.split("\x1f");
          return {
            kind: parsed.kind,
            repoUrl: parsed.repoUrl,
            repoSlug: parsed.repoSlug,
            ref: branch,
            subpath,
            installedTreeSha: treeSha,
            installedCommitSha: commitSha,
            installedCommitMessage: commitMessage || undefined,
            installedUpdatedAt: updatedAt || undefined,
            installedContentHash: contentHash,
          };
        }
      }
    } catch {
      // Not inside a git repo with an origin remote
    }

    // 3. Vercel `skills` CLI lockfile (~/.agents/.skill-lock.json or parent .skill-lock.json)
    const lockCandidates = [
      join(dirname(sourceDir), "..", ".skill-lock.json"),
      join(homedir(), ".agents", ".skill-lock.json"),
    ];
    for (const lockPath of lockCandidates) {
      if (!existsSync(lockPath)) continue;
      try {
        const parsedLock = JSON.parse(readFileSync(lockPath, "utf8")) as {
          skills?: Record<string, { sourceUrl?: string; skillPath?: string; skillFolderHash?: string }>;
        };
        const entry = parsedLock?.skills?.[skillId];
        if (!entry?.sourceUrl || !entry.skillFolderHash) continue;
        const parsed = parseGitSkillLocation(entry.sourceUrl, { allowFileScheme: this.allowFileScheme });
        const rawPath = (entry.skillPath ?? "").replaceAll("\\", "/");
        const subpath = rawPath.toLowerCase().endsWith("/skill.md")
          ? posix.dirname(rawPath)
          : rawPath.replace(/^\/+|\/+$/g, "");
        return {
          kind: parsed.kind,
          repoUrl: parsed.repoUrl,
          repoSlug: parsed.repoSlug,
          ref: parsed.ref ?? "main",
          subpath: subpath === "." ? "" : subpath,
          installedTreeSha: entry.skillFolderHash,
          installedCommitSha: entry.skillFolderHash,
          installedContentHash: contentHash,
        };
      } catch { /* ignore malformed lockfile */ }
    }

    return null;
  }

  async attachDetectedLocalProvenance(skillId: string, sourceDir: string): Promise<AgentSkill | undefined> {
    const skill = this.store.get(skillId);
    if (!skill?.packageDir) return skill;
    try {
      const detected = await this.detectLocalGitProvenance(skillId, sourceDir, skill.packageDir);
      if (detected) {
        this.store.setUpstreamSource(skillId, detected);
        return this.store.get(skillId);
      }
    } catch {
      // Non-fatal: keep skill without upstream tracking
    }
    return skill;
  }
}
