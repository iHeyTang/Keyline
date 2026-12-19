import type { PartnerCapabilityKey } from "../protocol.ts";
import {
  MCP_READ_ONLY_TOOLS,
  type McpHotContextHints,
  type McpRunGrant,
  type McpToolDescriptor,
  type McpToolsetId,
} from "./types.ts";

export interface McpToolsetMeta {
  id: McpToolsetId;
  summary: string;
  skillHint?: string;
  capabilityHint?: PartnerCapabilityKey;
}

export const MCP_TOOLSET_METADATA: Readonly<Record<McpToolsetId, McpToolsetMeta>> = {
  browser: {
    id: "browser",
    summary: "embedded web browser (open, snapshot, click, type, screenshot, takeover)",
    skillHint: "keyline-browser",
  },
  feishu: {
    id: "feishu",
    summary: "Feishu/Lark docs, wiki, drive, user OAuth & lark-cli/MCP sync",
    skillHint: "feishu-liaison",
  },
  github: {
    id: "github",
    summary: "GitHub repos, issues, PR diffs, comments & watchers",
  },
  automation: {
    id: "automation",
    summary: "scheduled tasks, folder/web watchers & launcher quick actions",
  },
  micro_tool_dev: {
    id: "micro_tool_dev",
    summary: "build, sandbox-test, import/export & manage micro-tools, plugins (.kplugin), packs (.kpack) & trace distill",
    skillHint: "keyline-micro-tools",
    capabilityHint: "extensions",
  },
  partner_admin: {
    id: "partner_admin",
    summary: "create/edit partners, list runtimes/models & manage external MCP servers",
    skillHint: "keyline-partner-admin",
    capabilityHint: "partner_admin",
  },
  connectors: {
    id: "connectors",
    summary: "manage Feishu/WeChat/WeCom/DingTalk/Reddit/Webhook connectors & QR",
    skillHint: "keyline-connectors",
    capabilityHint: "partner_admin",
  },
  skills_admin: {
    id: "skills_admin",
    summary: "search, install, bind, sync, upsert & manage shared skills",
  },
  project_admin: {
    id: "project_admin",
    summary: "manage projects, write Project Library files/ADRs & curate memory conflicts",
  },
  team_advanced: {
    id: "team_advanced",
    summary: "standalone channel tasks & async agent mailbox",
    capabilityHint: "team",
  },
  apple: {
    id: "apple",
    summary: "macOS Apple Calendar, Reminders & Mail",
  },
};

export const MCP_TOOLSET_ORDER: readonly McpToolsetId[] = [
  "browser",
  "feishu",
  "github",
  "automation",
  "micro_tool_dev",
  "partner_admin",
  "connectors",
  "skills_admin",
  "project_admin",
  "team_advanced",
  "apple",
];

/**
 * Legacy or merged alias -> canonical tool name exposed in the tiered catalog.
 * Preserves 100% backward compatibility for existing Skills, prompts, automations, and tests.
 */
export const LEGACY_TO_CANONICAL_TOOL: Readonly<Record<string, string>> = {
  secretary_create_matter: "matter_create",
  team_escalate_to_boss: "boss_ask_decision",
  team_retry_subtask: "team_subtask_recover",
  team_skip_subtask: "team_subtask_recover",
  shared_workspace_list: "artifact_list",
  matter_doc_list: "matter_doc_read",
  memory_propose: "memory_write",
  memory_forget: "memory_write",
  project_wiki_search: "project_wiki_list",
  project_wiki_save_file: "project_wiki_write",
  skill_list: "skill_read",
  browser_list_tabs: "browser_tabs",
  browser_switch_tab: "browser_tabs",
  browser_close: "browser_tabs",
  feishu_oauth_begin: "feishu_oauth",
  feishu_oauth_poll: "feishu_oauth",
  connector_qr_begin: "connector_qr",
  connector_qr_poll: "connector_qr",
  connector_update_binding: "connector_upsert",
  github_issue_search: "github_issue_list",
};

export function resolveCanonicalToolName(name: string): string {
  return LEGACY_TO_CANONICAL_TOOL[name] ?? name;
}

export interface NormalizedToolInvocation {
  handlerToolName: string;
  handlerArgs: Record<string, unknown>;
}

/**
 * Translates any canonical (merged) or legacy MCP tool call into the concrete
 * handler branch name & arguments expected by `handlers-*.ts`.
 */
export function normalizeCanonicalToolInvocation(
  grant: Pick<McpRunGrant, "rootTaskId">,
  toolName: string,
  args: Record<string, unknown>,
): NormalizedToolInvocation {
  switch (toolName) {
    case "boss_ask_decision":
      if (grant.rootTaskId) {
        return { handlerToolName: "team_escalate_to_boss", handlerArgs: args };
      }
      return { handlerToolName: "boss_ask_decision", handlerArgs: args };

    case "team_subtask_recover": {
      const action = String(args.action ?? "").trim().toLowerCase();
      if (action === "skip") {
        return {
          handlerToolName: "team_skip_subtask",
          handlerArgs: {
            taskId: args.taskId,
            reason: args.reason ?? args.feedback,
          },
        };
      }
      if (action === "retry") {
        return {
          handlerToolName: "team_retry_subtask",
          handlerArgs: {
            taskId: args.taskId,
            feedback: args.feedback ?? args.reason,
            ...(args.reassignToAgentId !== undefined ? { reassignToAgentId: args.reassignToAgentId } : {}),
            ...(args.bossSummary !== undefined ? { bossSummary: args.bossSummary } : {}),
          },
        };
      }
      throw new Error(`team_subtask_recover 的 action 必须为 "retry" 或 "skip"（收到：${action || "(空)"}）。`);
    }

    case "artifact_list":
      if (args.scope === "shared") {
        return { handlerToolName: "shared_workspace_list", handlerArgs: {} };
      }
      return { handlerToolName: "artifact_list", handlerArgs: args };

    case "matter_doc_read": {
      const hasId = typeof args.documentId === "string" && args.documentId.trim().length > 0;
      const hasKey = typeof args.docKey === "string" && args.docKey.trim().length > 0;
      if (!hasId && !hasKey) {
        return { handlerToolName: "matter_doc_list", handlerArgs: args };
      }
      return { handlerToolName: "matter_doc_read", handlerArgs: args };
    }

    case "memory_write": {
      const action = String(args.action ?? (args.value !== undefined ? "save" : "")).trim().toLowerCase();
      if (action === "forget" || action === "delete") {
        return {
          handlerToolName: "memory_forget",
          handlerArgs: {
            ...(args.scope !== undefined ? { scope: args.scope } : {}),
            key: args.key,
          },
        };
      }
      if (action === "save" || action === "propose" || action === "set") {
        return {
          handlerToolName: "memory_propose",
          handlerArgs: {
            ...(args.scope !== undefined ? { scope: args.scope } : {}),
            key: args.key,
            value: args.value,
            ...(args.scopeIntent !== undefined ? { scopeIntent: args.scopeIntent } : {}),
          },
        };
      }
      throw new Error(`memory_write 的 action 必须为 "save" 或 "forget"（收到：${action || "(空)"}）。`);
    }

    case "project_wiki_list":
      if (typeof args.query === "string" && args.query.trim()) {
        return { handlerToolName: "project_wiki_search", handlerArgs: args };
      }
      return { handlerToolName: "project_wiki_list", handlerArgs: args };

    case "project_wiki_write": {
      const hasSource = (typeof args.sourcePath === "string" && args.sourcePath.trim().length > 0)
        || (typeof args.artifactId === "string" && args.artifactId.trim().length > 0);
      if (hasSource && args.content === undefined) {
        return { handlerToolName: "project_wiki_save_file", handlerArgs: args };
      }
      return { handlerToolName: "project_wiki_write", handlerArgs: args };
    }

    case "skill_read":
      if (typeof args.id !== "string" || !args.id.trim()) {
        return { handlerToolName: "skill_list", handlerArgs: args };
      }
      return { handlerToolName: "skill_read", handlerArgs: args };

    case "browser_tabs": {
      const action = String(args.action ?? "list").trim().toLowerCase();
      if (action === "list") return { handlerToolName: "browser_list_tabs", handlerArgs: {} };
      if (action === "switch") return { handlerToolName: "browser_switch_tab", handlerArgs: { tabId: args.tabId, ...(args.reveal === true ? { reveal: true } : {}) } };
      if (action === "close") {
        return {
          handlerToolName: "browser_close",
          handlerArgs: args.tabId !== undefined ? { tabId: args.tabId } : {},
        };
      }
      throw new Error(`browser_tabs 的 action 必须为 "list"、"switch" 或 "close"（收到：${action || "(空)"}）。`);
    }

    case "feishu_oauth": {
      const hasSession = typeof args.sessionId === "string" && args.sessionId.trim().length > 0;
      const action = String(args.action ?? (hasSession ? "poll" : "begin")).trim().toLowerCase();
      if (action === "poll") {
        return { handlerToolName: "feishu_oauth_poll", handlerArgs: { sessionId: args.sessionId } };
      }
      if (action === "begin") {
        return { handlerToolName: "feishu_oauth_begin", handlerArgs: args };
      }
      throw new Error(`feishu_oauth 的 action 必须为 "begin" 或 "poll"（收到：${action || "(空)"}）。`);
    }

    case "connector_qr": {
      const hasSession = typeof args.sessionId === "string" && args.sessionId.trim().length > 0;
      const action = String(args.action ?? (hasSession ? "poll" : "begin")).trim().toLowerCase();
      if (action === "poll") {
        return {
          handlerToolName: "connector_qr_poll",
          handlerArgs: {
            sessionId: args.sessionId,
            agentId: args.agentId,
            ...(args.label !== undefined ? { label: args.label } : {}),
          },
        };
      }
      if (action === "begin") {
        return { handlerToolName: "connector_qr_begin", handlerArgs: args };
      }
      throw new Error(`connector_qr 的 action 必须为 "begin" 或 "poll"（收到：${action || "(空)"}）。`);
    }

    case "connector_upsert": {
      const hasBindingId = typeof args.bindingId === "string" && args.bindingId.trim().length > 0;
      const hasPlatform = typeof args.platform === "string" && args.platform.trim().length > 0;
      const hasAgentId = typeof args.agentId === "string" && args.agentId.trim().length > 0;
      if (hasBindingId && (!hasPlatform || !hasAgentId)) {
        return { handlerToolName: "connector_update_binding", handlerArgs: args };
      }
      return { handlerToolName: "connector_upsert", handlerArgs: args };
    }

    case "github_issue_list":
      if (typeof args.query === "string" && args.query.trim()) {
        return { handlerToolName: "github_issue_search", handlerArgs: args };
      }
      return { handlerToolName: "github_issue_list", handlerArgs: args };

    default:
      return { handlerToolName: toolName, handlerArgs: args };
  }
}

export function isReadOnlyToolInvocation(
  toolName: string,
  args: Record<string, unknown>,
  handlerToolName?: string,
): boolean {
  if (toolName === "browser_tabs") {
    const action = String(args.action ?? "list").trim().toLowerCase();
    return action === "list";
  }
  if (MCP_READ_ONLY_TOOLS.has(toolName)) return true;
  if (handlerToolName && MCP_READ_ONLY_TOOLS.has(handlerToolName)) return true;
  return false;
}

export function isToolReadOnlyDescriptor(tool: McpToolDescriptor): boolean {
  if (tool.annotations) return Boolean(tool.annotations.readOnlyHint);
  return MCP_READ_ONLY_TOOLS.has(tool.name);
}

/**
 * Formats a compact, high-accuracy TypeScript function signature from a tool's JSON Schema.
 * Used by `keyline_toolset_help` so models read exact field names/enums in ~45% of JSON Schema tokens.
 */
function formatSchemaType(schema: unknown, depth = 0): string {
  if (!schema || typeof schema !== "object") return "unknown";
  const s = schema as Record<string, unknown>;
  if (Array.isArray(s.enum) && s.enum.length > 0) {
    return s.enum.map((v) => JSON.stringify(v)).join(" | ");
  }
  const rawType = s.type;
  if (Array.isArray(rawType)) {
    return rawType.map((t) => String(t)).join(" | ");
  }
  if (rawType === "array") {
    const itemType = formatSchemaType(s.items, depth + 1);
    return itemType.includes(" ") || itemType.includes("|") ? `Array<${itemType}>` : `${itemType}[]`;
  }
  if (rawType === "object") {
    const props = s.properties && typeof s.properties === "object"
      ? (s.properties as Record<string, unknown>)
      : undefined;
    if (!props || Object.keys(props).length === 0) {
      if (s.additionalProperties && typeof s.additionalProperties === "object") {
        return `Record<string, ${formatSchemaType(s.additionalProperties, depth + 1)}>`;
      }
      return "Record<string, unknown>";
    }
    if (depth >= 2) {
      return `{ ${Object.keys(props).slice(0, 8).join(", ")}${Object.keys(props).length > 8 ? ", ..." : ""} }`;
    }
    const reqSet = new Set(Array.isArray(s.required) ? s.required.map(String) : []);
    const fields = Object.entries(props).map(([k, v]) => {
      const opt = reqSet.has(k) ? "" : "?";
      return `${k}${opt}: ${formatSchemaType(v, depth + 1)}`;
    });
    return `{ ${fields.join("; ")} }`;
  }
  if (rawType === "integer") return "number";
  if (typeof rawType === "string") return rawType;
  return "unknown";
}

export function formatToolTypeScriptSignature(tool: McpToolDescriptor): string {
  const schema = tool.inputSchema as Record<string, unknown>;
  const props = schema?.properties && typeof schema.properties === "object"
    ? (schema.properties as Record<string, unknown>)
    : {};
  const keys = Object.keys(props);
  if (keys.length === 0) return `${tool.name}({})`;
  return `${tool.name}(${formatSchemaType(schema, 0)})`;
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j]!;
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + cost);
      prev = temp;
    }
  }
  return dp[n]!;
}

/**
 * Validates gateway `input` against the target tool's JSON Schema and returns a self-healing
 * error message with `didYouMean` suggestions when a model misspells or omits required fields.
 */
export function validateGatewayToolInput(
  tool: McpToolDescriptor,
  args: Record<string, unknown>,
): string | undefined {
  const schema = tool.inputSchema as Record<string, unknown>;
  const props = schema?.properties && typeof schema.properties === "object"
    ? (schema.properties as Record<string, Record<string, unknown>>)
    : {};
  const validKeys = Object.keys(props);
  const required = Array.isArray(schema?.required) ? schema.required.map(String) : [];

  const missing = required.filter((k) => args[k] === undefined);
  const unknown = schema?.additionalProperties === false
    ? Object.keys(args).filter((k) => !(k in props))
    : [];

  if (missing.length === 0 && unknown.length === 0) return undefined;

  const parts: string[] = [`工具 ${tool.name} 参数校验失败：`];
  if (missing.length > 0) {
    parts.push(`缺少必填字段 [${missing.join(", ")}]`);
  }
  if (unknown.length > 0) {
    const hints = unknown.map((uk) => {
      let best = "";
      let bestDist = Infinity;
      for (const vk of validKeys) {
        const d = levenshtein(uk.toLowerCase(), vk.toLowerCase());
        if (d < bestDist) {
          bestDist = d;
          best = vk;
        }
      }
      return best && bestDist <= Math.max(3, Math.floor(best.length / 2))
        ? `"${uk}" (did you mean "${best}"?)`
        : `"${uk}"`;
    });
    parts.push(`未知字段 [${hints.join(", ")}]`);
  }
  parts.push(`正确签名：${formatToolTypeScriptSignature(tool)}`);
  return parts.join("；");
}

export function capabilityToUnlockedToolsets(capability: PartnerCapabilityKey): McpToolsetId[] {
  switch (capability) {
    case "extensions":
      return ["micro_tool_dev"];
    case "partner_admin":
      return ["partner_admin", "connectors"];
    case "team":
      return ["team_advanced"];
    case "memory_write":
      return [];
  }
}

const FEISHU_URL_OR_INTENT_RE =
  /(?:feishu\.cn|larksuite\.com|larkoffice\.com|飞书文档|飞书知识库|飞书多维表格|飞书表格|飞书云盘|飞书\s*(?:wiki|doc|sheet|bitable|oauth|mcp)|lark-cli|feishu_)/i;
const GITHUB_URL_OR_INTENT_RE =
  /(?:github\.com\/[^\s]+|\bgithub\s+(?:issue|issues|pr|prs|pull\s+request|repo|repos|仓库|评论|工单)\b|github_(?:repo|issue|pr|connections|watcher))/i;
const GENERIC_HTTP_URL_RE = /https?:\/\/[^\s<>"'`)]+/gi;
const BROWSER_INTENT_RE =
  /(?:内置浏览器|内部浏览器|侧(?:边)?栏浏览器|侧栏打开|展示画布|查看画布|边做边看|当前网页|网页引用|打开网页|浏览器打开|访问网页|网页截图|帮我登录|页面截图|browser_open|browser_snapshot|playwright)/i;

export interface DetectHotContextInput {
  promptText?: string;
  externalPlatform?: string;
  hasActiveBrowserTabs?: boolean;
  hasProject?: boolean;
  projectContextUrls?: readonly string[];
  explicitSkillIds?: readonly string[];
  extraUnlockedToolsets?: readonly McpToolsetId[];
}

/**
 * Pure, deterministic detector for Layer-2 hot auto-mount hints.
 * Promotes high-frequency multi-step toolsets (browser, feishu, github, project) directly
 * into `tools/list` when clearly relevant, keeping normal chats ultra-lean.
 */
export function detectMcpHotContext(input: DetectHotContextInput): McpHotContextHints {
  const prompt = input.promptText ?? "";
  const skillSet = new Set(input.explicitSkillIds ?? []);
  const projectUrls = (input.projectContextUrls ?? []).join(" ");

  const feishu = input.externalPlatform === "feishu"
    || skillSet.has("feishu-liaison")
    || FEISHU_URL_OR_INTENT_RE.test(prompt);

  const github = input.externalPlatform === "github"
    || GITHUB_URL_OR_INTENT_RE.test(prompt)
    || /github\.com/i.test(projectUrls);

  const urls = prompt.match(GENERIC_HTTP_URL_RE) ?? [];
  const hasNonPlatformUrl = urls.some((raw) => {
    const lower = raw.toLowerCase();
    return !lower.includes("feishu.cn")
      && !lower.includes("larksuite.com")
      && !lower.includes("larkoffice.com")
      && !lower.includes("github.com");
  });

  const browser = Boolean(input.hasActiveBrowserTabs)
    || skillSet.has("keyline-browser")
    || hasNonPlatformUrl
    || BROWSER_INTENT_RE.test(prompt);

  const unlocked = new Set<McpToolsetId>(input.extraUnlockedToolsets ?? []);
  if (skillSet.has("keyline-micro-tools")) unlocked.add("micro_tool_dev");
  if (skillSet.has("keyline-partner-admin")) unlocked.add("partner_admin");
  if (skillSet.has("keyline-connectors")) unlocked.add("connectors");
  if (skillSet.has("keyline-browser")) unlocked.add("browser");
  if (skillSet.has("feishu-liaison")) unlocked.add("feishu");

  return {
    ...(browser ? { browser: true } : {}),
    ...(feishu ? { feishu: true } : {}),
    ...(github ? { github: true } : {}),
    ...(input.hasProject ? { project: true } : {}),
    ...(unlocked.size > 0 ? { unlockedToolsets: [...unlocked] } : {}),
  };
}
