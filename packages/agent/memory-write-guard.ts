import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename } from "node:path";
import { collectWikiFilesFlat, resolveProjectWikiRoot } from "./project-wiki.ts";
import type { Memory, TaskProject } from "./protocol.ts";

export type MemoryScopeIntent = "cross_project_preference" | "role_methodology" | "personal_context";

export interface MemoryWriteGuardDecision {
  blocked: boolean;
  reason?: string;
  matchedSignal?: string;
  redirectTool?: "project_wiki_write" | "memory_write";
  redirectScope?: "device";
  suggestedProjectId?: string;
  suggestedPath?: string;
}

export interface MemoryMisplacedProjectEntry {
  scope: string;
  key: string;
  value: string;
  updatedAt: number;
  projectId: string;
  projectName: string;
  matchedSignal: string;
  suggestedPath: string;
}

const PERSONAL_PREFERENCE_CUE_RE =
  /(?:我喜欢|我偏好|我的习惯|称呼我|回复风格|输出风格|回答风格|语言偏好|默认用中文|默认用英文|简洁回复|不要废话|时区|个人身份|沟通风格|tone|prefer concise|communication style|call me|timezone)/i;

const PROJECT_FACT_CODE_RE =
  /(?:\/api\/[a-z0-9_/-]+|\/v\d+\/[a-z0-9_/-]+|\/auth\/[a-z0-9_/-]+|\b(?:wiki|src|packages)\/[a-z0-9_./-]+\.[a-z0-9]{1,6}\b|\bAGENTS\.md\b|\bCREATE\s+TABLE\b|\b(?:decisions|architecture|runbook)\.md\b)/i;

const DECISION_CUE_RE = /(?:决策|拍板|约定|红线|选型|改用|禁用|必须使用|decision|adr|convention|rule)/i;
const RUNBOOK_CUE_RE = /(?:构建|打包|部署|发布|启动|端口|测试环境|排查|踩坑|命令|build|deploy|runbook|port|troubleshoot)/i;

function suggestWikiPathForText(text: string): string {
  if (DECISION_CUE_RE.test(text)) return "wiki/decisions.md";
  if (RUNBOOK_CUE_RE.test(text)) return "wiki/runbook.md";
  return "wiki/architecture.md";
}

function normalizePathVariants(rawPath: string | undefined): string[] {
  const clean = rawPath?.trim();
  if (!clean) return [];
  const home = homedir();
  const variants = new Set<string>([clean.toLowerCase()]);
  if (home && clean.startsWith(home)) {
    variants.add(`~${clean.slice(home.length)}`.toLowerCase());
  }
  return [...variants].filter((v) => v.length >= 6);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsWholeOrCjkTerm(haystackLower: string, term: string): boolean {
  const t = term.trim().toLowerCase();
  if (!t) return false;
  if (/[\p{Script=Han}]/u.test(t)) {
    return t.length >= 2 && haystackLower.includes(t);
  }
  if (t.length < 3) return false;
  const re = new RegExp(`(?:^|[^a-z0-9_-])${escapeRegExp(t)}(?:$|[^a-z0-9_-])`, "i");
  return re.test(haystackLower);
}

/**
 * Deterministic 0-token write-time guard preventing project-specific facts, paths, and architecture
 * decisions from leaking into cross-project unified memories (`global` / `agent:<id>`).
 */
export function evaluateMemoryWriteInProjectContext(params: {
  project?: Pick<TaskProject, "id" | "name" | "slug" | "defaultCwd" | "wikiDir">;
  orgWorkspaceDir?: string;
  scope: string;
  key: string;
  value: string;
  scopeIntent?: string;
}): MemoryWriteGuardDecision {
  const { project, scope, key, value, scopeIntent } = params;
  if (!project) return { blocked: false };
  // Channel-scoped and device-scoped memories are isolated from cross-project/cross-device sync
  if (scope.startsWith("channel:") || scope.startsWith("device:")) return { blocked: false };

  const combined = `${key}\n${value}`;
  const lower = combined.toLowerCase();
  const explicitCrossProject =
    scopeIntent === "cross_project_preference"
    || scopeIntent === "role_methodology"
    || scopeIntent === "personal_context";
  const hasPersonalPreferenceCue = PERSONAL_PREFERENCE_CUE_RE.test(combined);

  // 1. Explicit project working directory match (always project-specific, even if intent claims preference)
  const cwdVariants = normalizePathVariants(project.defaultCwd);
  for (const variant of cwdVariants) {
    if (lower.includes(variant)) {
      return {
        blocked: true,
        matchedSignal: `project_cwd:${variant}`,
        redirectTool: "project_wiki_write",
        suggestedProjectId: project.id,
        suggestedPath: suggestWikiPathForText(combined),
        reason: `该条目包含项目「${project.name}」的本地目录路径，写入跨项目长期记忆会在其他项目中串台；请改用 project_wiki_write 沉淀到本项目资料库。`,
      };
    }
  }

  // 2. Existing project Wiki file paths match
  if (params.orgWorkspaceDir) {
    try {
      const { path: wikiRoot } = resolveProjectWikiRoot(params.orgWorkspaceDir, project);
      if (existsSync(wikiRoot)) {
        for (const f of collectWikiFilesFlat(wikiRoot).slice(0, 50)) {
          if (f.relativePath !== "AGENTS.md" && lower.includes(f.relativePath.toLowerCase())) {
            return {
              blocked: true,
              matchedSignal: `wiki_path:${f.relativePath}`,
              redirectTool: "project_wiki_write",
              suggestedProjectId: project.id,
              suggestedPath: f.relativePath,
              reason: `该条目直接引用了项目「${project.name}」的资料库文档（${f.relativePath}），请改用 project_wiki_write 直接更新该文档。`,
            };
          }
        }
      }
    } catch {
      // Ignore filesystem errors
    }
  }

  // Allow explicitly framed cross-project personal preference / methodology if no concrete path leaked
  if (explicitCrossProject && hasPersonalPreferenceCue) {
    return { blocked: false };
  }

  // 3. Project name / slug match
  if (containsWholeOrCjkTerm(lower, project.name)) {
    return {
      blocked: true,
      matchedSignal: `project_name:${project.name}`,
      redirectTool: "project_wiki_write",
      suggestedProjectId: project.id,
      suggestedPath: suggestWikiPathForText(combined),
      reason: `该条目绑定了项目「${project.name}」的专属上下文，不应写入跨项目记忆（${scope}）；请改用 project_wiki_write 写入项目资料库。`,
    };
  }
  if (project.slug && project.slug.trim().length >= 4 && containsWholeOrCjkTerm(lower, project.slug)) {
    return {
      blocked: true,
      matchedSignal: `project_slug:${project.slug}`,
      redirectTool: "project_wiki_write",
      suggestedProjectId: project.id,
      suggestedPath: suggestWikiPathForText(combined),
      reason: `该条目绑定了项目「${project.name}」（${project.slug}）的专属上下文，请改用 project_wiki_write 写入项目资料库。`,
    };
  }

  // 4. Strong implementation/architecture fact pattern inside a project task without personal preference framing
  const cwdBase = project.defaultCwd?.trim() ? basename(project.defaultCwd.trim()) : "";
  if (
    !explicitCrossProject
    && !hasPersonalPreferenceCue
    && (PROJECT_FACT_CODE_RE.test(combined) || (cwdBase.length >= 4 && containsWholeOrCjkTerm(lower, cwdBase)))
  ) {
    return {
      blocked: true,
      matchedSignal: "project_implementation_fact",
      redirectTool: "project_wiki_write",
      suggestedProjectId: project.id,
      suggestedPath: suggestWikiPathForText(combined),
      reason: `当前处于项目「${project.name}」任务中，该条目属于具体代码/接口/架构事实而非跨项目个人偏好；请改用 project_wiki_write 写入项目资料库。`,
    };
  }

  return { blocked: false };
}

const LOCAL_URI_SCHEME_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`)\],，。；;）】]+/gi;
const LOCAL_UNIX_HOME_DIR_RE = /(?:^|[\s"'`(\[：:=（【,\u4e00-\u9fff])(?:\/Users\/[A-Za-z0-9._-]+(?:\/[^\s"'`)\],，。；;）】]*)?|\/home\/[A-Za-z0-9._-]+(?:\/[^\s"'`)\],，。；;）】]*)?)/;
const LOCAL_TILDE_DIR_RE = /(?:^|[\s"'`(\[：:=（【,\u4e00-\u9fff])~\/(?:Library|Documents|Desktop|Downloads|Applications|\.ssh|\.config|\.aws|\.kube|\.gnupg|\.codex|\.gemini|\.claude)\/[^\s"'`)\],，。；;）】]*/i;
const LOCAL_WINDOWS_PATH_RE = /(?:^|[\s"'`(\[：:=（【,\u4e00-\u9fff])[A-Za-z]:(?:\\[^\s"'`)\],，。；;）】]+|\/(?:Users|Program Files|Windows|CodeRepo|Work|Projects|Dev)\b[^\s"'`)\],，。；;）】]*)/i;
const LOCAL_BINARY_PATH_RE = /(?:^|[\s"'`(\[：:=（【,\u4e00-\u9fff])(?:\/usr\/local\/bin\/|\/opt\/homebrew\/|\/opt\/local\/bin\/|\/Applications\/[^/\s"'`)\]]+\.app)[^\s"'`)\],，。；;）】]*/i;
const LOCAL_KEY_FILE_PATH_RE = /(?:^|[\s"'`(\[：:=（【,\u4e00-\u9fff])(?:~\/|\/|[A-Za-z]:\\)[^\s"'`)\],，。；;）】]+\.(?:pem|p12|pfx|key|jks|keystore|mobileprovision)\b/i;
const KEYCHAIN_MENTION_RE = /(?:钥匙串|keychain|凭据管理器|credential\s+manager)/i;
const KEYCHAIN_LOCAL_ENTRY_RE = /(?:service\s*=|account\s*=|security\s+find-|generic-password|internet-password|公证凭据|签名证书|Developer\s+ID|Notarization|本机.*(?:钥匙串|凭据库)|登录钥匙串)/i;

/**
 * Deterministic 0-token guard preventing machine-local paths, binary locations, and local keychain/private-key
 * references from polluting cross-device `global` memories. Guides callers to `scope: "device"` (never synced).
 */
export function evaluateMemoryWriteForMachineLocalLeak(params: {
  scope: string;
  key: string;
  value: string;
  scopeIntent?: string;
}): MemoryWriteGuardDecision {
  const { scope, key, value } = params;
  if (scope.trim().toLowerCase() !== "global") {
    return { blocked: false };
  }

  const combined = `${key}\n${value}`;
  // Strip public/remote URIs (https://..., file://..., etc.) before scanning for local filesystem paths
  // so URLs like https://certs.apple.com/AppleWWDRCA.pem never trigger false positives.
  const combinedWithoutUrls = combined.replace(LOCAL_URI_SCHEME_RE, " ");

  const keyFileMatch = LOCAL_KEY_FILE_PATH_RE.exec(combinedWithoutUrls);
  if (keyFileMatch) {
    return {
      blocked: true,
      matchedSignal: `local_key_file_path:${keyFileMatch[0].trim()}`,
      redirectTool: "memory_write",
      redirectScope: "device",
      reason: "该条目包含本机私钥/证书文件绝对路径，写入 global 会同步到其他设备并造成路径失效或误判；请改存 scope=\"device\"（仅本机生效，绝不同步）。",
    };
  }

  if (KEYCHAIN_MENTION_RE.test(combined) && KEYCHAIN_LOCAL_ENTRY_RE.test(combined)) {
    return {
      blocked: true,
      matchedSignal: "local_keychain_entry",
      redirectTool: "memory_write",
      redirectScope: "device",
      reason: "该条目包含当前设备钥匙串/公证凭据定位信息，仅对本机有效；请改存 scope=\"device\"（仅本机生效，绝不同步）。",
    };
  }

  const binMatch = LOCAL_BINARY_PATH_RE.exec(combinedWithoutUrls);
  if (binMatch) {
    return {
      blocked: true,
      matchedSignal: `local_binary_path:${binMatch[0].trim()}`,
      redirectTool: "memory_write",
      redirectScope: "device",
      reason: "该条目包含本机二进制或应用绝对路径，跨设备（如 Mac/Windows）环境不一致；请改存 scope=\"device\"（仅本机生效，绝不同步）。",
    };
  }

  const dirMatch = LOCAL_UNIX_HOME_DIR_RE.exec(combinedWithoutUrls)
    ?? LOCAL_TILDE_DIR_RE.exec(combinedWithoutUrls)
    ?? LOCAL_WINDOWS_PATH_RE.exec(combinedWithoutUrls);
  if (dirMatch) {
    return {
      blocked: true,
      matchedSignal: `local_dir_path:${dirMatch[0].trim()}`,
      redirectTool: "memory_write",
      redirectScope: "device",
      reason: "该条目包含单机绝对目录路径，写入 global 会污染其他设备的上下文；请改存 scope=\"device\"（仅本机生效，绝不同步）或将通用规则写入对应项目资料库。",
    };
  }

  return { blocked: false };
}

/**
 * Audits existing cross-project memories (`global` / `agent:*`) for legacy entries that appear
 * to belong to a specific Project Library so users/agents can migrate or prune them.
 */
export function findMisplacedProjectMemories(
  memories: readonly Memory[],
  projects: readonly Pick<TaskProject, "id" | "name" | "slug" | "defaultCwd" | "wikiDir">[],
): MemoryMisplacedProjectEntry[] {
  if (memories.length === 0 || projects.length === 0) return [];
  const findings: MemoryMisplacedProjectEntry[] = [];
  for (const item of memories) {
    if (findings.length >= 30) break;
    if (item.scope.startsWith("channel:") || item.scope.startsWith("device:")) continue;
    const combined = `${item.key}\n${item.value}`;
    const lower = combined.toLowerCase();
    for (const proj of projects) {
      let matchedSignal: string | undefined;
      for (const variant of normalizePathVariants(proj.defaultCwd)) {
        if (lower.includes(variant)) {
          matchedSignal = `defaultCwd:${variant}`;
          break;
        }
      }
      if (!matchedSignal && containsWholeOrCjkTerm(lower, proj.name)) {
        matchedSignal = `projectName:${proj.name}`;
      }
      if (!matchedSignal && proj.slug && proj.slug.trim().length >= 4 && containsWholeOrCjkTerm(lower, proj.slug)) {
        matchedSignal = `projectSlug:${proj.slug}`;
      }
      if (matchedSignal) {
        findings.push({
          scope: item.scope,
          key: item.key,
          value: item.value,
          updatedAt: item.updatedAt,
          projectId: proj.id,
          projectName: proj.name,
          matchedSignal,
          suggestedPath: suggestWikiPathForText(combined),
        });
        break;
      }
    }
  }
  return findings;
}
