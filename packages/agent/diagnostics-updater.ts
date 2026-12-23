import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createZipArchive, type ZipWriteEntry } from "./ktool-zip.ts";
import {
  OS_SANDBOX_SETTING_KEY,
  isMacOsSandboxAvailable,
  normalizeOsSandboxSettings,
  type OsSandboxSettings,
} from "./os-sandbox.ts";
import {
  BUDGET_ROUTING_SETTING_KEY,
  normalizeBudgetRoutingPolicy,
  type BudgetRoutingPolicy,
} from "./budget-router.ts";
import type { AgentStore } from "./store.ts";

export const KEYLINE_APP_VERSION = "0.4.3";
export const APP_UPDATE_FEED_SETTING_KEY = "app.update_feed_url";
const OFFICIAL_UPDATE_ORIGIN = "https://keyline.iheytang.com";
const OFFICIAL_UPDATE_FEED_URL = `${OFFICIAL_UPDATE_ORIGIN}/v1/meta/region`;
const OFFICIAL_INSTALLERS: Record<string, string> = {
  "darwin-aarch64": "Keyline-Setup-aarch64-apple-darwin.zip",
  "darwin-x86_64": "Keyline-Setup-x86_64-apple-darwin.zip",
  "windows-x86_64": "Keyline-Setup-x86_64-pc-windows-msvc.exe",
};

export interface AppUpdateCheckResult {
  currentVersion: string;
  latestVersion?: string;
  updateAvailable: boolean;
  releaseNotes?: string;
  publishedAt?: string;
  downloadUrl?: string;
  feedUrl?: string;
  status: "up_to_date" | "update_available" | "error";
  message: string;
}

export interface DiagnosticBundleExportResult {
  filename: string;
  path: string;
  base64: string;
  sizeBytes: number;
  generatedAt: number;
  counts: {
    organizations: number;
    projects: number;
    agents: number;
    memories: number;
    skills: number;
    microTools: number;
    schedules: number;
    webWatchers: number;
    connectors: number;
    auditEvents: number;
    recentRuns: number;
  };
}

const SECRET_SCRUB_PATTERNS: readonly RegExp[] = [
  /\b(sk-[a-zA-Z0-9_-]{12,}|ghp_[a-zA-Z0-9]{16,}|github_pat_[a-zA-Z0-9_]{20,}|xox[baprs]-[a-zA-Z0-9-]{12,}|lin_api_[a-zA-Z0-9]{16,}|ntn_[a-zA-Z0-9]{16,}|secret_[a-zA-Z0-9]{16,}|AIza[0-9A-Za-z_-]{20,})\b/g,
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi,
  /((?:password|passwd|secret|token|api_?key|authorization)\s*[:=]\s*["']?)([^\s"',;}{]{6,})/gi,
];

const BENIGN_SECRET_TYPE_OR_PROSE_WORDS = new Set([
  "string",
  "number",
  "boolean",
  "unknown",
  "any",
  "void",
  "never",
  "object",
  "undefined",
  "null",
  "none",
  "true",
  "false",
  "record",
  "promise",
  "array",
  "buffer",
  "uint8array",
  "date",
  "optional",
  "required",
  "default",
  "refresh",
  "expired",
  "missing",
  "invalid",
  "rotate",
  "rotation",
  "error",
  "failed",
  "status",
  "header",
  "prefix",
  "format",
  "length",
  "scope",
  "budget",
  "usage",
  "count",
  "limit",
  "check",
  "verify",
  "update",
  "revoke",
  "clear",
  "empty",
  "bearer",
  "basic",
  "oauth",
]);

function isBenignCodeSecretExpression(prefix: string, rawValue: string): boolean {
  // Quoted values (e.g. token="...") are always scrubbed as potential literal secrets.
  if (/["']$/.test(prefix)) return false;
  // Unquoted function calls, subscripts, shell variable expansions, or null/boolean keywords
  // (e.g. `token = get_token(...)`, `token = ga_query.get_access_token()`, `token = data['k']`, `token=$TOKEN`)
  // are code expressions rather than literal secrets.
  if (/^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_:-]*\})$/.test(rawValue)) return true;
  if (/^[A-Za-z_][A-Za-z0-9_.]*(?:\(|\[)/.test(rawValue)) return true;
  const lower = rawValue.replace(/[?)>,]+$/, "").toLowerCase();
  if (BENIGN_SECRET_TYPE_OR_PROSE_WORDS.has(lower)) return true;
  // Dotted member access like `cfg.apiKey` / `opts.token` or typed generic `Promise<string>`
  if (/^[a-zA-Z_][a-zA-Z0-9_]*\.[a-zA-Z_][a-zA-Z0-9_.]*$/.test(rawValue)) return true;
  // Plain camelCase / snake_case code identifier without digits or high-entropy symbols
  // (e.g. `const secret = mySecret`, `token = refreshToken`)
  if (/^[a-z][a-zA-Z_]{4,28}$/.test(rawValue) && (/[A-Z]/.test(rawValue) || rawValue.includes("_"))) {
    return true;
  }
  return false;
}

export function scrubDiagnosticText(input: string): string {
  let out = input;
  for (const pattern of SECRET_SCRUB_PATTERNS) {
    out = out.replace(pattern, (match, prefix?: string, value?: string) => {
      if (typeof prefix === "string" && prefix.length > 0 && prefix !== match) {
        if (typeof value === "string" && isBenignCodeSecretExpression(prefix, value)) {
          return match;
        }
        return `${prefix}[REDACTED]`;
      }
      return "[REDACTED]";
    });
  }
  return out;
}

function parseSemver(raw: string): [number, number, number, string] | null {
  const clean = raw.trim().replace(/^v/i, "");
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(clean);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ?? ""];
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return a.localeCompare(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return (pa[i] as number) - (pb[i] as number);
  }
  // Stable release (no prerelease tag) > prerelease tag
  if (!pa[3] && pb[3]) return 1;
  if (pa[3] && !pb[3]) return -1;
  return pa[3].localeCompare(pb[3]);
}

function platformKey(platform: string, arch: string): string {
  const osName = platform === "darwin" ? "darwin" : platform === "win32" ? "windows" : platform;
  const archName = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : arch;
  return `${osName}-${archName}`;
}

export async function checkForAppUpdate(options: {
  currentVersion?: string;
  feedUrl?: string;
  platform?: string;
  arch?: string;
  fetchImpl?: typeof fetch;
} = {}): Promise<AppUpdateCheckResult> {
  const currentVersion = (options.currentVersion || KEYLINE_APP_VERSION).trim();
  const feedUrl = options.feedUrl?.trim() || process.env.KEYLINE_UPDATE_FEED_URL?.trim() || OFFICIAL_UPDATE_FEED_URL;
  if (!/^https?:\/\/\S+$/i.test(feedUrl)) {
    return {
      currentVersion,
      updateAvailable: false,
      feedUrl,
      status: "error",
      message: "更新源地址必须为合法的 http:// 或 https:// URL。",
    };
  }

  const doFetch = options.fetchImpl ?? fetch;
  try {
    const resp = await doFetch(feedUrl, {
      headers: {
        Accept: "application/json",
        "User-Agent": `Keyline/${currentVersion}`,
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!resp.ok) {
      return {
        currentVersion,
        updateAvailable: false,
        feedUrl,
        status: "error",
        message: `检查更新失败（HTTP ${resp.status}）。`,
      };
    }
    const payload = (await resp.json()) as Record<string, unknown>;
    const officialFeed = feedUrl === OFFICIAL_UPDATE_FEED_URL;
    // The official site reads the desktop release mirror version. Custom feeds
    // continue to use the Tauri manifest or GitHub Releases API format.
    const publicSite = payload.publicSite && typeof payload.publicSite === "object" ? payload.publicSite : {};
    const officialVersion = "releaseVersion" in publicSite ? publicSite.releaseVersion : undefined;
    const customVersion = typeof payload.version === "string" ? payload.version : payload.tag_name;
    const rawVersion = officialFeed ? officialVersion : customVersion;
    const latestVersion = typeof rawVersion === "string" ? rawVersion.trim().replace(/^v/i, "") : "";
    if (!latestVersion || (officialFeed && (payload.ok !== true || !/^\d+\.\d+\.\d+$/.test(latestVersion)))) {
      return {
        currentVersion,
        updateAvailable: false,
        feedUrl,
        status: "error",
        message: "更新清单缺少有效的版本号。",
      };
    }

    const pKey = platformKey(options.platform ?? process.platform, options.arch ?? process.arch);
    const platforms = payload.platforms as Record<string, { url?: string }> | undefined;
    const mirrorAvailable = "downloadMirror" in publicSite && publicSite.downloadMirror === "oss";
    const installer = mirrorAvailable ? OFFICIAL_INSTALLERS[pKey] : undefined;
    let downloadUrl = officialFeed
      ? (installer ? `${OFFICIAL_UPDATE_ORIGIN}/downloads/latest/${installer}` : `${OFFICIAL_UPDATE_ORIGIN}/#download`)
      : platforms?.[pKey]?.url
        || (typeof payload.html_url === "string" ? payload.html_url : undefined)
        || (typeof payload.url === "string" ? payload.url : undefined);
    if (downloadUrl && !/^https?:\/\/\S+$/i.test(downloadUrl)) {
      downloadUrl = undefined;
    }

    const releaseNotes = typeof payload.notes === "string"
      ? payload.notes.slice(0, 2_000)
      : typeof payload.body === "string"
        ? payload.body.slice(0, 2_000)
        : undefined;
    const publishedAt = typeof payload.pub_date === "string"
      ? payload.pub_date
      : typeof payload.published_at === "string"
        ? payload.published_at
        : undefined;

    const cmp = compareSemver(latestVersion, currentVersion);
    if (cmp > 0) {
      return {
        currentVersion,
        latestVersion,
        updateAvailable: true,
        ...(releaseNotes ? { releaseNotes } : {}),
        ...(publishedAt ? { publishedAt } : {}),
        ...(downloadUrl ? { downloadUrl } : {}),
        feedUrl,
        status: "update_available",
        message: `发现新版本 v${latestVersion}（当前 v${currentVersion}）。`,
      };
    }
    return {
      currentVersion,
      latestVersion,
      updateAvailable: false,
      ...(publishedAt ? { publishedAt } : {}),
      feedUrl,
      status: "up_to_date",
      message: `当前已是最新版本（v${currentVersion}）。`,
    };
  } catch (err) {
    return {
      currentVersion,
      updateAvailable: false,
      feedUrl,
      status: "error",
      message: `无法连接更新服务器：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function exportDiagnosticBundle(
  store: AgentStore,
  options: { currentVersion?: string; outputDir?: string } = {},
): DiagnosticBundleExportResult {
  const generatedAt = Date.now();
  const currentVersion = options.currentVersion || KEYLINE_APP_VERSION;
  const orgs = store.workspace.listOrganizations();
  const projects = store.workspace.listProjects();
  const agents = store.workspace.listAgents();
  const memories = store.memory.list();
  const skills = store.skills.list();
  const microTools = store.workspace.listTools();
  const schedules = store.listTaskSchedules();
  const webWatchers = store.webWatchers.list();
  const connectors = store.connectors.listEndpoints().map((ep) => ({
    id: ep.id,
    platform: ep.platform,
    label: ep.label,
    enabled: ep.enabled,
    status: ep.status,
    lastError: ep.lastError ? scrubDiagnosticText(ep.lastError) : undefined,
  }));
  const auditEvents = store.audit.list({ limit: 200 }).map((ev) => ({
    id: ev.id,
    createdAt: ev.createdAt,
    category: ev.category,
    action: ev.action,
    actorType: ev.actorType,
    riskLevel: ev.riskLevel,
    outcome: ev.outcome,
    ...(ev.target ? { target: scrubDiagnosticText(ev.target) } : {}),
    detail: JSON.parse(scrubDiagnosticText(JSON.stringify(ev.detail ?? {}))),
  }));

  const recentRunsRaw = store.listRecentRunDiagnostics(50);
  const recentRuns = recentRunsRaw.map((r) => ({
    id: r.id,
    status: r.status,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    error: r.error ? scrubDiagnosticText(r.error) : undefined,
  }));

  const sandboxSettings = normalizeOsSandboxSettings(
    store.workspace.getWorkspaceSettingJson<Partial<OsSandboxSettings>>(OS_SANDBOX_SETTING_KEY),
  );
  const budgetSettings = normalizeBudgetRoutingPolicy(
    store.workspace.getWorkspaceSettingJson<Partial<BudgetRoutingPolicy>>(BUDGET_ROUTING_SETTING_KEY),
  );

  const counts = {
    organizations: orgs.length,
    projects: projects.length,
    agents: agents.length,
    memories: memories.length,
    skills: skills.length,
    microTools: microTools.length,
    schedules: schedules.length,
    webWatchers: webWatchers.length,
    connectors: connectors.length,
    auditEvents: auditEvents.length,
    recentRuns: recentRuns.length,
  };

  const summaryDoc = {
    schemaVersion: 1,
    generatedAt,
    generatedAtIso: new Date(generatedAt).toISOString(),
    app: {
      name: "Keyline",
      version: currentVersion,
    },
    environment: {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      osRelease: os.release(),
      cpuCount: os.cpus().length,
      totalMemMb: Math.round(os.totalmem() / (1024 * 1024)),
      macOsSandboxAvailable: isMacOsSandboxAvailable(),
    },
    counts,
    security: {
      osSandbox: sandboxSettings,
      budgetGuardrails: {
        dailyBudgetUsd: budgetSettings.dailyBudgetUsd ?? null,
        tieredRoutingEnabled: budgetSettings.tieredRoutingEnabled,
        onExceedAction: budgetSettings.onExceedAction,
      },
    },
    connectors,
  };

  const readmeText = [
    "Keyline 脱敏诊断包 (Diagnostic Bundle)",
    "========================================",
    `生成时间：${new Date(generatedAt).toISOString()}`,
    `软件版本：Keyline v${currentVersion} (${process.platform}/${process.arch})`,
    "",
    "本压缩包严格遵循零密钥原则，仅包含：",
    "  1. diagnostics.json — 运行环境、数据库条目计数、安全沙箱与连接器状态摘要",
    "  2. audit-recent.json — 最近 200 条经脱敏处理的安全审计事件",
    "  3. recent-runs.json — 最近 50 条运行记录的状态与脱敏错误摘要",
    "",
    "本压缩包不包含任何 API Key、Token、钥匙串密钥、聊天正文、记忆正文或本地工作区源码。",
  ].join("\n");

  const entries: ZipWriteEntry[] = [
    { name: "README.txt", data: Buffer.from(readmeText, "utf8") },
    { name: "diagnostics.json", data: Buffer.from(JSON.stringify(summaryDoc, null, 2), "utf8") },
    { name: "audit-recent.json", data: Buffer.from(JSON.stringify(auditEvents, null, 2), "utf8") },
    { name: "recent-runs.json", data: Buffer.from(JSON.stringify(recentRuns, null, 2), "utf8") },
  ];

  const zipBuf = createZipArchive(entries);
  const stamp = new Date(generatedAt).toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const filename = `keyline-diagnostics-${stamp}.zip`;
  const targetDir = options.outputDir?.trim() || path.join(store.dataDir, "diagnostics");
  fs.mkdirSync(targetDir, { recursive: true });
  const filePath = path.join(targetDir, filename);
  fs.writeFileSync(filePath, zipBuf);

  return {
    filename,
    path: filePath,
    base64: zipBuf.toString("base64"),
    sizeBytes: zipBuf.length,
    generatedAt,
    counts,
  };
}
