import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { formatInlineA2UIToolEmbedSnippet } from "../a2ui.ts";
import { computeScheduleStartsAt, resolveValidTimeZone } from "../automation-draft.ts";
import {
  inferDecisionQuestionKind,
  isDecisionQuestionKind,
  isDecisionReversibility,
  normalizeStructuredDecisionOptions,
} from "../autonomy-protocol.ts";
import { CREDENTIAL_IN_MEMORY } from "../memory.ts";
import {
  compilePartnerAppearance,
  describePartnerAppearance,
  designDistinctPartnerAppearance,
  extractMofliPaletteUsage,
  MOFLI_VALID_EYES,
  MOFLI_VALID_MATERIALS,
  MOFLI_VALID_SHAPE_IDS,
  MOFLI_VALID_SKIN_IDS,
  MOFLI_VALID_TEMPERAMENTS,
  normalizePartnerAppearanceSpec,
  type PartnerAppearanceSpec,
  type PartnerPaletteUsage,
} from "../mofli-appearance.ts";
import { normalizeOrgNameMentionsToVariable } from "../org-prompt.ts";
import { findBuiltinTool, runBuiltinToolHeadless } from "../builtin-tools.ts";
import { transformJson } from "../json-tools.ts";
import { convertUnitBatch, evaluateSafeMathExpression, parseColorString } from "../local-utilities.ts";
import { computeTextDiff } from "../text-diff.ts";
import {
  buildProjectWikiTree,
  ensureProjectWikiScaffold,
  readProjectWikiFile,
  resolveProjectWikiRoot,
  searchProjectWikiDirect,
  writeProjectWikiFile,
} from "../project-wiki.ts";
import {
  clearToolDataDir,
  ensureToolSourcesRoot,
  exportMicroToolPackage,
  importMicroToolArchive,
  importMicroToolPackage,
  inspectMicroToolImport,
  MICRO_TOOL_DATA_DIR_NAME,
  MICRO_TOOL_PACKAGES_DIR_NAME,
  removeToolPackageDir,
  resolveToolDataDir,
  runMicroToolSandbox,
  testMicroToolDraft,
  testMicroToolPackageDir,
  validateToolSecretKeyName,
  type MicroToolSecretStore,
} from "../micro-tool-runner.ts";
import { hasElevatedMicroToolPermissions } from "../micro-tool-host-api.ts";
import {
  isBuiltinAdminOnlySkill,
  renderSkillTemplateVars,
  resolveEffectiveAgentSkills,
} from "../skills.ts";
import { publishVibeMicroTool } from "../vibe-tool-builder.ts";
import {
  DEFAULT_SECRETARY_AGENT_ID, MAX_UPLOAD_BYTES, boundText, errorMessage,
  type AgentMcpPolicy, type AgentProfile, type AgentProfileInput, type ApprovalActionKind, type ApprovalDecisionResult,
  type BrowserTakeoverReason, type ChannelRole,
  type ConnectorReplyMode, type ConnectorTrustScope, type DecisionOption, type DecisionQuestionKind, type DecisionReversibility,
  type ExternalChannelLink, type HostToolResult,
  type KtoolImportPreview, type MatterDocumentFormat, type MatterDocumentKind, type MatterDocumentStatus,
  type McpServerTransport, type PartnerCapabilityKey, type QuickActionAcceptsInput, type QuickActionKind, type QuickActionRunMode,
  type QuickActionTransform, type RelayRuntimeContext, type ReviewVerdict, type ScheduleWorkflowMode,
  type SecretInputFieldSpec, type SecretInputTarget,
  type TaskScheduleCadence, type ToolDefinition, type ToolRegistryRecord, type ToolScopeMode,
} from "../protocol.ts";
import type { ControlledBrowserManager } from "../browser/browser-manager.ts";
import type { BrowserNavigateAction, BrowserScrollDirection } from "../browser/types.ts";
import type { SameGroupPeerInfo } from "../connectors/connector-manager.ts";
import { platformDisplayName } from "../connectors/outbound-renderer.ts";
import type {
  ConnectorPlatform,
  ConnectorSecretPayload,
  ConnectorVerifyResult,
  PartnerConnectorRecord,
  PartnerConnectorUpsertInput,
} from "../connectors/types.ts";
import { buildSkillMarkdown, discoverLocalFilesystemSkills } from "../skills.ts";
import {
  KEYLINE_PLUGIN_ELEVATED_PERMISSIONS,
  type KeylinePluginImportPreview,
  type KeylinePluginRecord,
} from "../plugins/types.ts";
import type { KeylinePluginImportSource } from "../plugins/plugin-registry.ts";
import type { KpackConflictMode, KpackInstallPreview } from "../template-pack.ts";
import type { AgentStore } from "../store.ts";
import { selectBestOwnerLocally } from "../task-router.ts";
import type { PartnerCapabilityProfile } from "../partner-capabilities.ts";
import {
  resolveForgettableMemoryScopes,
  resolveReadableMemoryScopes,
  resolveWritableMemoryScope,
} from "../unified-memory.ts";
import {
  ensureMatterSharedDir, inferMimeType, listSharedWorkspaceFiles, materializeArtifactToDir,
  resolveAgentRuntimeSkillsDir, syncAgentRuntimeSkills,
} from "../workspace-isolation.ts";
import {
  MAX_KTOOL_ARCHIVE_BYTES,
  UNHANDLED_MCP_TOOL,
  buildToolCardSnippet,
  formatToolImportApprovalReason,
  isPathInside,
  parseTimeOfDay,
  requiresToolImportApproval,
  resolveGrantPath,
  resolveToolPackageSource,
  type McpRunGrant,
  type McpToolContext,
} from "./types.ts";

const RENDER_TOOL_SLUG_ALIASES: Record<string, readonly string[]> = {
  json: ["json-viewer", "keyline.json-viewer"],
  "json-tool": ["json-viewer", "keyline.json-viewer"],
  "json-viewer": ["json-viewer", "keyline.json-viewer"],
  "json_viewer": ["json-viewer", "keyline.json-viewer"],
  "keyline.json-viewer": ["json-viewer", "keyline.json-viewer"],
  diff: ["text-diff", "diff", "keyline.diff"],
  "text-diff": ["text-diff", "diff", "keyline.diff"],
  "keyline.diff": ["text-diff", "diff", "keyline.diff"],
  qr: ["qr-code", "keyline.qr-code"],
  qrcode: ["qr-code", "keyline.qr-code"],
  "qr-code": ["qr-code", "keyline.qr-code"],
  "keyline.qr-code": ["qr-code", "keyline.qr-code"],
  color: ["color-picker", "keyline.color-picker"],
  "color-picker": ["color-picker", "keyline.color-picker"],
  "keyline.color-picker": ["color-picker", "keyline.color-picker"],
  calc: ["calc-converter", "keyline.calc-converter"],
  calculator: ["calc-converter", "keyline.calc-converter"],
  "calc-converter": ["calc-converter", "keyline.calc-converter"],
  "keyline.calc-converter": ["calc-converter", "keyline.calc-converter"],
  clipboard: ["keyline.clipboard-history", "clipboard-history"],
  "clipboard-history": ["keyline.clipboard-history", "clipboard-history"],
  image: ["image-compressor", "keyline.image-compressor"],
  "image-compressor": ["image-compressor", "keyline.image-compressor"],
  "keyline.image-compressor": ["image-compressor", "keyline.image-compressor"],
  files: ["quick-files", "keyline.quick-files"],
  "quick-files": ["quick-files", "keyline.quick-files"],
  "keyline.quick-files": ["quick-files", "keyline.quick-files"],
};

function matchesOfficialToolRole(tool: { id: string; slug: string; triggers?: string[] }, role: "json" | "diff" | "qr" | "color" | "calc"): boolean {
  const s = tool.slug.toLowerCase();
  const id = tool.id.toLowerCase();
  const tr = tool.triggers ?? [];
  if (role === "json") return tr.includes("json") || s === "json-viewer" || id === "keyline.json-viewer";
  if (role === "diff") return tr.includes("diff") || s === "text-diff" || s === "diff" || id === "keyline.diff";
  if (role === "qr") return tr.includes("qr_generate") || tr.includes("qr_decode") || s === "qr-code" || id === "keyline.qr-code";
  if (role === "color") return tr.includes("color") || s === "color-picker" || id === "keyline.color-picker";
  if (role === "calc") return tr.includes("calc") || s === "calc-converter" || id === "keyline.calc-converter";
  return false;
}

function formatCompactByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export async function handleToolsAndSkillsMcpTool(
  ctx: McpToolContext,
  grant: McpRunGrant,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const ws = ctx.store.workspace;
  switch (name) {
      case "keyline_list_tools": {
        const latestAgent = ws.getAgent(grant.agentId) ?? grant.agent;
        const allowAll = latestAgent.extensionIds.includes("*");
        const allowedSet = new Set(latestAgent.extensionIds);
        const rawSource = typeof args.sourceKind === "string" ? args.sourceKind : undefined;
        const sourceKind = rawSource === "builtin" || rawSource === "agent_authored"
          || rawSource === "community_package" || rawSource === "community_mcp" || rawSource === "plugin"
          ? rawSource : undefined;
        const includeDisabled = args.includeDisabled === true;
        const includeAllProjects = args.includeAllProjects === true;
        const requestedProjectId = typeof args.projectId === "string" ? args.projectId.trim() : "";
        const grantProjectId = (grant.rootTaskId ? ctx.store.background.findTask(grant.rootTaskId)?.projectId : undefined)
          ?? (grant.taskId ? ctx.store.background.findTask(grant.taskId)?.projectId : undefined);
        const projectsById = new Map(ws.listProjects(true).map((p) => [p.id, p]));
        const isOwner = (grant.externalTrustScope ?? "owner") === "owner";
        const sourcesRootDir = isOwner ? ensureToolSourcesRoot(ctx.store.dataDir) : undefined;
        const dataRootDir = isOwner ? join(ctx.store.dataDir, MICRO_TOOL_DATA_DIR_NAME) : undefined;
        const tools = ws.listTools({
          enabledOnly: !includeDisabled,
          ...(sourceKind ? { sourceKind } : {}),
          ...(typeof args.query === "string" && args.query.trim() ? { query: args.query.trim() } : {}),
        }).filter((tool) => {
          if (!allowAll && !allowedSet.has(tool.id) && !allowedSet.has(tool.slug)) return false;
          const mode = tool.scopeMode ?? (tool.projectId ? "project" : "global");
          if (requestedProjectId === "global") {
            return mode === "global";
          }
          if (requestedProjectId) {
            return mode === "project_bound" || tool.projectId === requestedProjectId;
          }
          if (includeAllProjects) return true;
          if (mode === "global" || mode === "project_bound") return true;
          if (!tool.projectId) return true;
          const proj = projectsById.get(tool.projectId);
          if (proj?.archived) return false;
          return Boolean(grantProjectId && tool.projectId === grantProjectId);
        });
        return {
          ...(sourcesRootDir ? { sourcesRootDir } : {}),
          ...(dataRootDir ? { dataRootDir } : {}),
          ...(grantProjectId ? { currentProjectId: grantProjectId } : {}),
          tools: tools.map((tool) => {
            const mode = tool.scopeMode ?? (tool.projectId ? "project" : "global");
            const boundProject = tool.projectId ? projectsById.get(tool.projectId) : undefined;
            const existingSourceDir = isOwner && tool.sourceKind !== "builtin" && tool.sourceRef && existsSync(tool.sourceRef)
              ? tool.sourceRef
              : undefined;
            const dataScopeProjectId = mode === "project_bound"
              ? (requestedProjectId && requestedProjectId !== "global" ? requestedProjectId : grantProjectId)
              : undefined;
            const resolvedDataDir = isOwner && tool.sourceKind !== "builtin" && dataRootDir
              ? (() => { try { return resolveToolDataDir(dataRootDir, tool.slug, dataScopeProjectId); } catch { return undefined; } })()
              : undefined;
            return {
              id: tool.id,
              slug: tool.slug,
              title: tool.title,
              description: tool.description,
              sourceKind: tool.sourceKind,
              version: tool.version,
              scopeMode: mode,
              ...(tool.projectId ? { projectId: tool.projectId } : {}),
              ...(boundProject ? { projectName: boundProject.name } : {}),
              enabled: tool.enabled,
              showInLauncher: tool.showInLauncher,
              hasCustomView: tool.hasCustomView,
              inputSchema: tool.inputSchema,
              permissions: tool.permissions,
              humanRunCount: tool.humanRunCount,
              agentRunCount: tool.agentRunCount,
              ...(existingSourceDir ? { sourceDir: existingSourceDir } : {}),
              ...(isOwner && tool.sourceKind !== "builtin" && tool.packageDir ? { packageDir: tool.packageDir } : {}),
              ...(resolvedDataDir ? { dataDir: resolvedDataDir } : {}),
              toolUrl: `keyline://tool/${tool.id}`,
            };
          }),
        };
      }

      case "keyline_render_tool": {
        const rawToolId = String(args.toolId ?? "").trim();
        if (!rawToolId) throw new Error("请提供要渲染的 A2UI 工具标识（toolId 或 slug，例如 json-viewer）。");
        const candidates = [rawToolId, ...(RENDER_TOOL_SLUG_ALIASES[rawToolId.toLowerCase()] ?? [])];
        let tool = candidates.map((c) => ws.findTool(c)).find(Boolean);
        if (!tool) {
          const aliasKey = rawToolId.toLowerCase();
          const roleForAlias = aliasKey === "json" || aliasKey === "json-tool" || aliasKey === "json-viewer"
            ? "json"
            : aliasKey === "diff" || aliasKey === "text-diff"
              ? "diff"
              : aliasKey === "qr" || aliasKey === "qrcode" || aliasKey === "qr-code"
                ? "qr"
                : aliasKey === "color" || aliasKey === "color-picker"
                  ? "color"
                  : aliasKey === "calc" || aliasKey === "calculator" || aliasKey === "calc-converter"
                    ? "calc"
                    : null;
          if (roleForAlias) {
            tool = ws.listTools({ enabledOnly: true }).find((t) => matchesOfficialToolRole(t, roleForAlias));
          }
        }
        if (!tool) {
          throw new Error(
            `找不到工具「${rawToolId}」。可调用 keyline_list_tools 查看已安装小工具，或在模板广场安装对应官方小工具（如 json-viewer、text-diff、qr-code、color-picker、calc-converter）。`,
          );
        }
        if (!tool.enabled) {
          throw new Error(`小工具「${tool.title}」当前已停用。`);
        }

        const isBuiltin = tool.sourceKind === "builtin" && Boolean(findBuiltinTool(tool.id));
        if (!isBuiltin) {
          const latestAgent = ws.getAgent(grant.agentId) ?? grant.agent;
          if (latestAgent.mcpPolicy.extensions === false) {
            throw new Error(`当前伙伴未开通「Keyline 小工具与扩展」权限，无法渲染自定义工具「${tool.title}」（内置工具不受限）。`);
          }
          const allowAll = latestAgent.extensionIds.includes("*");
          if (!allowAll && !latestAgent.extensionIds.includes(tool.id) && !latestAgent.extensionIds.includes(tool.slug)) {
            throw new Error(`当前伙伴未被授权使用小工具：${tool.title}`);
          }
          if (!tool.hasCustomView) {
            throw new Error(`小工具「${tool.title}」是无界面 Schema 工具（非 A2UI 面板），请改用 keyline_run_tool 执行。`);
          }
        }

        const rawInput = args.input && typeof args.input === "object" && !Array.isArray(args.input)
          ? { ...(args.input as Record<string, unknown>) }
          : {};
        let title = typeof args.title === "string" && args.title.trim() ? args.title.trim().slice(0, 160) : undefined;

        if (typeof args.inputFilePath === "string" && args.inputFilePath.trim()) {
          const resolvedFile = resolveGrantPath(grant, args.inputFilePath);
          if (!existsSync(resolvedFile)) {
            throw new Error(`找不到指定输入文件：${resolvedFile}`);
          }
          const stat = statSync(resolvedFile);
          if (!stat.isFile()) {
            throw new Error(`指定输入路径不是文件：${resolvedFile}`);
          }
          if (stat.size > 512 * 1024) {
            throw new Error("输入文件超过 512 KiB 上限，请改用 artifact_publish 或截取关键片段后再渲染工具小窗。");
          }
          const fileText = readFileSync(resolvedFile, "utf8");
          if (matchesOfficialToolRole(tool, "diff")) {
            if (typeof rawInput.before !== "string" && typeof rawInput.after !== "string") {
              rawInput.before = fileText;
            }
          } else if (typeof rawInput.text !== "string") {
            rawInput.text = fileText;
          }
          if (!title) {
            title = basename(resolvedFile);
          }
        }

        let subtitle: string | undefined;
        let fallbackMarkdown: string | undefined;

        if (matchesOfficialToolRole(tool, "json")) {
          if (typeof rawInput.text !== "string") {
            if (rawInput.data !== undefined) {
              rawInput.text = typeof rawInput.data === "string" ? rawInput.data : JSON.stringify(rawInput.data, null, 2);
              delete rawInput.data;
            } else if (rawInput.json !== undefined) {
              rawInput.text = typeof rawInput.json === "string" ? rawInput.json : JSON.stringify(rawInput.json, null, 2);
              delete rawInput.json;
            } else if (rawInput.value !== undefined) {
              rawInput.text = typeof rawInput.value === "string" ? rawInput.value : JSON.stringify(rawInput.value, null, 2);
              delete rawInput.value;
            }
          }
          const jsonSource = typeof rawInput.text === "string" ? rawInput.text : "";
          if (!jsonSource.trim()) {
            throw new Error("渲染 JSON 工具小窗需要提供 input.text / input.data 或 inputFilePath。");
          }
          const analyzed = transformJson(jsonSource, { operation: "format", indent: "2" });
          if (analyzed.ok && analyzed.stats) {
            const rootKind = analyzed.stats.rootType.toLowerCase();
            const countLabel = rootKind === "array"
              ? `${analyzed.stats.entryCount} 项`
              : rootKind === "object"
                ? `${analyzed.stats.entryCount} 字段`
                : analyzed.stats.rootType;
            subtitle = `JSON · ${countLabel} · ${formatCompactByteSize(analyzed.stats.bytes)}`;
            const clipped = analyzed.formatted.length > 3_800
              ? `${analyzed.formatted.slice(0, 3_800)}\n// …已截断，完整内容请在 Keyline 桌面端查看`
              : analyzed.formatted;
            fallbackMarkdown = `${title ? `**${title}**（${subtitle}）\n` : ""}\`\`\`json\n${clipped}\n\`\`\``;
          } else {
            subtitle = analyzed.error?.line
              ? `JSON 待修复 · 第 ${analyzed.error.line} 行`
              : "JSON 语法待修复";
            const clipped = jsonSource.length > 3_800 ? `${jsonSource.slice(0, 3_800)}\n…` : jsonSource;
            fallbackMarkdown = `${title ? `**${title}**（${subtitle}）\n` : ""}\`\`\`json\n${clipped}\n\`\`\``;
          }
        } else if (matchesOfficialToolRole(tool, "diff")) {
          if (typeof rawInput.before !== "string") {
            if (typeof rawInput.left === "string") { rawInput.before = rawInput.left; delete rawInput.left; }
            else if (typeof rawInput.old === "string") { rawInput.before = rawInput.old; delete rawInput.old; }
          }
          if (typeof rawInput.after !== "string") {
            if (typeof rawInput.right === "string") { rawInput.after = rawInput.right; delete rawInput.right; }
            else if (typeof rawInput.new === "string") { rawInput.after = rawInput.new; delete rawInput.new; }
          }
          const before = typeof rawInput.before === "string" ? rawInput.before : "";
          const after = typeof rawInput.after === "string" ? rawInput.after : "";
          const diff = computeTextDiff(before, after, { ignoreWhitespace: Boolean(rawInput.ignoreWhitespace) });
          subtitle = diff.stats.identical
            ? `文本一致 · ${diff.stats.totalBeforeLines} 行`
            : `+${diff.stats.added} / -${diff.stats.removed} 行`;
          if (diff.unified) {
            const clipped = diff.unified.length > 3_800 ? `${diff.unified.slice(0, 3_800)}\n…` : diff.unified;
            fallbackMarkdown = `${title ? `**${title}**（${subtitle}）\n` : ""}\`\`\`diff\n${clipped}\n\`\`\``;
          } else {
            fallbackMarkdown = `**${title || tool.title}**（${subtitle}）`;
          }
        } else if (matchesOfficialToolRole(tool, "qr")) {
          const qrText = typeof rawInput.text === "string" ? rawInput.text.trim() : "";
          if (qrText) {
            const byteLen = Buffer.byteLength(qrText, "utf8");
            if (byteLen > 669) {
              throw new Error(`二维码内容超出离线编码上限（${byteLen} / 669 字节）。`);
            }
            subtitle = `二维码 · ${formatCompactByteSize(byteLen)}`;
            fallbackMarkdown = `${title ? `**${title}**\n` : ""}> 二维码内容：${qrText}`;
          } else {
            fallbackMarkdown = `**${title || tool.title}**（请在 Keyline 桌面端使用二维码小窗）`;
          }
        } else if (matchesOfficialToolRole(tool, "color")) {
          const colorStr = typeof rawInput.color === "string" && rawInput.color.trim() ? rawInput.color.trim() : "#2563EB";
          rawInput.color = colorStr;
          const parsed = parseColorString(colorStr);
          if (parsed) {
            subtitle = `${parsed.hex} · ${parsed.rgb}`;
            fallbackMarkdown = `**${title || "色值与对比度"}**：\`${parsed.hex}\` / \`${parsed.rgb}\` / \`${parsed.hsl}\`（白底 ${parsed.contrastWhite}:1 ${parsed.wcagOnWhite}，黑底 ${parsed.contrastBlack}:1 ${parsed.wcagOnBlack}）`;
          }
        } else if (matchesOfficialToolRole(tool, "calc")) {
          const expr = typeof rawInput.expression === "string" ? rawInput.expression.trim() : "";
          if (expr) {
            const evaluated = evaluateSafeMathExpression(expr);
            if (evaluated.ok) {
              subtitle = `= ${evaluated.formatted}`;
              fallbackMarkdown = `**${title || "计算结果"}**：\`${expr}\` = **${evaluated.formatted}**`;
            }
          } else if (rawInput.value !== undefined && typeof rawInput.unit === "string" && rawInput.unit.trim()) {
            const converted = convertUnitBatch(Number(rawInput.value), rawInput.unit.trim());
            if (converted) {
              subtitle = `${rawInput.value} ${rawInput.unit.trim()} 单位换算`;
              fallbackMarkdown = `**${title || "单位换算"}**：${rawInput.value} ${rawInput.unit.trim()}`;
            }
          }
        } else {
          fallbackMarkdown = `**${title || tool.title}**（Keyline 交互工具小窗，请在桌面端查看）`;
        }

        const grantProjectId = (grant.rootTaskId ? ctx.store.background.findTask(grant.rootTaskId)?.projectId : undefined)
          ?? (grant.taskId ? ctx.store.background.findTask(grant.taskId)?.projectId : undefined);
        const explicitProjectId = typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : undefined;
        const effectiveProjectId = tool.scopeMode === "project_bound"
          ? (explicitProjectId ?? grantProjectId)
          : tool.projectId;

        let height: number | undefined;
        if (typeof args.height === "number" && Number.isFinite(args.height)) {
          height = Math.max(180, Math.min(640, Math.round(args.height)));
        }

        const saved = ws.saveToolEmbed({
          toolId: tool.id,
          ...(title ? { title } : {}),
          ...(subtitle ? { subtitle } : {}),
          ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
          input: rawInput,
          ...(fallbackMarkdown ? { fallbackMarkdown } : {}),
        });
        ws.recordToolRun(tool.id, "agent", null);

        const embedSnippet = formatInlineA2UIToolEmbedSnippet({
          toolId: tool.id,
          embedId: saved.id,
          ...(saved.title ? { title: saved.title } : {}),
          ...(saved.subtitle ? { subtitle: saved.subtitle } : {}),
          ...(saved.projectId ? { projectId: saved.projectId } : {}),
          ...(height !== undefined ? { height } : {}),
        });

        return {
          embedId: saved.id,
          toolId: tool.id,
          slug: tool.slug,
          title: saved.title ?? tool.title,
          ...(saved.subtitle ? { subtitle: saved.subtitle } : {}),
          toolUrl: `keyline://tool/${tool.id}`,
          embedSnippet,
          instruction: "请将 embedSnippet 原样粘贴到回复正文的对应位置，Keyline 对话流会直接渲染该工具的原生 A2UI 交互小窗（无需再重复贴原始代码块）。",
        };
      }

      case "keyline_run_tool": {
        const toolId = String(args.toolId ?? "").trim();
        if (!toolId) throw new Error("请提供小工具标识（toolId 或 slug）。");
        const tool = ws.getTool(toolId);
        if (!tool.enabled) throw new Error(`小工具「${tool.title}」当前已停用。`);
        const latestAgent = ws.getAgent(grant.agentId) ?? grant.agent;
        const allowAll = latestAgent.extensionIds.includes("*");
        if (!allowAll && !latestAgent.extensionIds.includes(tool.id) && !latestAgent.extensionIds.includes(tool.slug)) {
          throw new Error(`当前伙伴未被授权使用小工具：${tool.title}`);
        }
        const input = (args.input && typeof args.input === "object" && !Array.isArray(args.input)
          ? args.input : {}) as Record<string, unknown>;
        if (tool.sourceKind === "community_package" || tool.sourceKind === "agent_authored") {
          try {
            const grantProjectId = (grant.rootTaskId ? ctx.store.background.findTask(grant.rootTaskId)?.projectId : undefined)
              ?? (grant.taskId ? ctx.store.background.findTask(grant.taskId)?.projectId : undefined);
            const explicitProjectId = typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : undefined;
            const effectiveProjectId = tool.scopeMode === "project_bound"
              ? (explicitProjectId ?? grantProjectId)
              : tool.projectId;
            const boundProject = effectiveProjectId ? ws.findProject(effectiveProjectId) : undefined;
            const projectContext = boundProject
              ? {
                  id: boundProject.id,
                  name: boundProject.name,
                  ...(boundProject.slug ? { slug: boundProject.slug } : {}),
                  ...(boundProject.defaultCwd ? { defaultCwd: boundProject.defaultCwd } : {}),
                  wikiDir: resolveProjectWikiRoot(ctx.store.orgWorkspaceRoot(boundProject.orgId), boundProject).path,
                  ...(boundProject.referencePaths?.length ? { referencePaths: [...boundProject.referencePaths] } : {}),
                }
              : undefined;
            const ran = await runMicroToolSandbox(tool, input, {
              actor: "agent",
              rootDataDir: join(ctx.store.dataDir, "micro-tools-data"),
              ...(ctx.callbacks.toolSecretStore ? { secretStore: ctx.callbacks.toolSecretStore } : {}),
              ...(ctx.callbacks.microToolHostBridge ? { hostApiBridge: ctx.callbacks.microToolHostBridge } : {}),
              ...(projectContext ? { projectContext } : {}),
            });
            const artifacts = ran.artifacts.map((art) =>
              ctx.store.putArtifact(
                grant.runId,
                art.name,
                art.mimeType,
                art.text !== undefined ? Buffer.from(art.text, "utf8") : Buffer.from(art.base64 ?? "", "base64"),
              ),
            );
            ws.recordToolRun(tool.id, "agent", null);
            return {
              toolId: tool.id,
              slug: tool.slug,
              actor: "agent",
              output: ran.output,
              artifacts: artifacts.map((a) => ({ ...a, previewLink: `keyline://artifact/${a.id}` })),
              durationMs: ran.durationMs,
            };
          } catch (err) {
            ws.recordToolRun(tool.id, "agent", errorMessage(err));
            throw err;
          }
        }
        if (tool.sourceKind === "builtin") {
          try {
            const ran = runBuiltinToolHeadless(tool.id, input);
            const artifacts = ran.artifacts.map((artifact) =>
              ctx.store.putArtifact(
                grant.runId,
                artifact.name,
                artifact.mimeType,
                artifact.text !== undefined
                  ? Buffer.from(artifact.text, "utf8")
                  : Buffer.from(artifact.base64 ?? "", "base64"),
              ),
            );
            ws.recordToolRun(tool.id, "agent", null);
            return {
              toolId: tool.id,
              slug: tool.slug,
              actor: "agent",
              output: ran.output,
              artifacts: artifacts.map((a) => ({ ...a, previewLink: `keyline://artifact/${a.id}` })),
              durationMs: ran.durationMs,
            };
          } catch (err) {
            ws.recordToolRun(tool.id, "agent", errorMessage(err));
            throw err;
          }
        }
        throw new Error(`工具「${tool.title}」的来源类型（${tool.sourceKind}）暂未配置运行器。`);
      }

      case "keyline_inspect_tool_package": {
        const source = resolveToolPackageSource(grant, args);
        const existingTools = ws.listTools();
        const preview = inspectMicroToolImport(
          source.kind === "directory"
            ? { kind: "directory", sourceDir: source.sourceDir }
            : { kind: "archive", data: source.data },
          existingTools,
        );
        const existing = existingTools.find((t) => t.id === preview.id || t.slug === preview.slug);
        const needsApproval = requiresToolImportApproval(preview, existing, grant.agent.id);
        return {
          ...preview,
          iconDataUrl: undefined,
          hasIcon: Boolean(preview.iconDataUrl),
          requiresApproval: needsApproval,
          ...(source.displayPath ? { sourcePath: source.displayPath } : {}),
        };
      }

      case "keyline_test_micro_tool": {
        const input = (args.input && typeof args.input === "object" && !Array.isArray(args.input)
          ? args.input : {}) as Record<string, unknown>;
        const rawTestAction = args.testAction && typeof args.testAction === "object" && !Array.isArray(args.testAction)
          ? args.testAction as Record<string, unknown>
          : undefined;
        const testAction = rawTestAction && typeof rawTestAction.actionName === "string" && rawTestAction.actionName.trim()
          ? {
              actionName: rawTestAction.actionName.trim(),
              ...(typeof rawTestAction.sourceComponentId === "string" && rawTestAction.sourceComponentId.trim()
                ? { sourceComponentId: rawTestAction.sourceComponentId.trim() }
                : {}),
              dataModel: (rawTestAction.dataModel && typeof rawTestAction.dataModel === "object" && !Array.isArray(rawTestAction.dataModel)
                ? rawTestAction.dataModel : {}) as Record<string, unknown>,
              context: (rawTestAction.context && typeof rawTestAction.context === "object" && !Array.isArray(rawTestAction.context)
                ? rawTestAction.context : {}) as Record<string, unknown>,
            }
          : undefined;
        const timeoutMs = typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
          ? Math.max(1_000, Math.min(Math.round(args.timeoutMs), 60_000))
          : undefined;
        const waitForUpdateMs = typeof args.waitForUpdateMs === "number" && Number.isFinite(args.waitForUpdateMs)
          ? Math.max(0, Math.min(Math.round(args.waitForUpdateMs), 10_000))
          : undefined;
        const testProjectId = (typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : undefined)
          ?? (grant.rootTaskId ? ctx.store.background.findTask(grant.rootTaskId)?.projectId : undefined)
          ?? (grant.taskId ? ctx.store.background.findTask(grant.taskId)?.projectId : undefined);
        const testProject = testProjectId ? ws.findProject(testProjectId) : undefined;
        const testProjectContext = testProject
          ? {
              id: testProject.id,
              name: testProject.name,
              ...(testProject.slug ? { slug: testProject.slug } : {}),
              ...(testProject.defaultCwd ? { defaultCwd: testProject.defaultCwd } : {}),
              wikiDir: resolveProjectWikiRoot(ctx.store.orgWorkspaceRoot(testProject.orgId), testProject).path,
              ...(testProject.referencePaths?.length ? { referencePaths: [...testProject.referencePaths] } : {}),
            }
          : undefined;

        if (typeof args.sourceDir === "string" && args.sourceDir.trim()) {
          const resolvedDir = resolveGrantPath(grant, args.sourceDir);
          const mode = args.mode === "a2ui" || args.mode === "schema" || args.mode === "auto" ? args.mode : "auto";
          return await testMicroToolPackageDir({
            sourceDir: resolvedDir,
            input,
            mode,
            testAction,
            timeoutMs,
            waitForUpdateMs,
            ...(testProjectContext ? { projectContext: testProjectContext } : {}),
            ...(ctx.callbacks.microToolTestHostBridge ? { hostApiBridge: ctx.callbacks.microToolTestHostBridge } : {}),
          });
        }

        const slug = String(args.slug ?? "draft-preview").trim().slice(0, 64) || "draft-preview";
        const title = String(args.title ?? "草稿试跑").trim().slice(0, 120) || "草稿试跑";
        const description = typeof args.description === "string" ? args.description.trim() : "";
        const ui = args.ui === "a2ui" || args.ui === "schema" ? args.ui : undefined;
        const code = String(args.code ?? "").trim();
        if (!code) throw new Error("请提供多文件包目录（sourceDir）或单文件脚本代码（code）。");
        const inputSchema = args.inputSchema && typeof args.inputSchema === "object" && !Array.isArray(args.inputSchema)
          ? args.inputSchema as Record<string, unknown>
          : { type: "object", properties: {} };
        const permissions = Array.isArray(args.permissions)
          ? args.permissions.filter((p): p is string => typeof p === "string")
          : [];
        return await testMicroToolDraft({
          slug,
          title,
          description,
          ui,
          inputSchema,
          permissions,
          code,
          input,
          testAction,
          timeoutMs,
          waitForUpdateMs,
          ...(testProjectContext ? { projectContext: testProjectContext } : {}),
          ...(ctx.callbacks.microToolTestHostBridge ? { hostApiBridge: ctx.callbacks.microToolTestHostBridge } : {}),
        });
      }

      case "keyline_save_micro_tool": {
        const slug = String(args.slug ?? "").trim();
        const title = String(args.title ?? "").trim();
        const description = typeof args.description === "string" ? args.description.trim() : "";
        const ui = args.ui === "a2ui" || args.ui === "schema" ? args.ui : undefined;
        const code = String(args.code ?? "").trim();
        if (!slug || !title || !code) {
          throw new Error("保存小工具需要提供 slug、title 和 code。");
        }
        const inputSchema = args.inputSchema && typeof args.inputSchema === "object" && !Array.isArray(args.inputSchema)
          ? args.inputSchema as Record<string, unknown>
          : { type: "object", properties: {} };
        const permissions = Array.isArray(args.permissions)
          ? args.permissions.filter((p): p is string => typeof p === "string")
          : [];
        const existingTools = ws.listTools();
        const existingTool = existingTools.find((t) => t.id === `tool:${slug.toLowerCase()}` || t.slug === slug.toLowerCase());
        if (hasElevatedMicroToolPermissions(permissions)) {
          const decision = await ctx.callbacks.requestApproval({
            channelId: grant.channelId,
            taskId: grant.taskId,
            runId: grant.runId,
            agentId: grant.agentId,
            actionKind: "tool_publish",
            title: existingTool
              ? `允许「${grant.agent.name}」升级工具「${title}」（含高风险权限）？`
              : `允许「${grant.agent.name}」上架工具「${title}」（含高风险权限）？`,
            detail: {
              toolName: `${title} (${slug})`,
              toolId: `tool:${slug.toLowerCase()}`,
              slug: slug.toLowerCase(),
              isUpgrade: Boolean(existingTool),
              riskLevel: "elevated",
              permissions,
              reason: `申请高风险权限：${permissions.join("、")}`,
            },
          });
          if (decision !== "approved") {
            return {
              saved: false,
              approved: false,
              permissions,
              message: "用户未批准保存包含高风险权限的小工具，已取消上架。",
            };
          }
        }
        const showInLauncher = args.showInLauncher !== false;
        const rootToolsDir = join(ctx.store.dataDir, MICRO_TOOL_PACKAGES_DIR_NAME);
        const rootSourcesDir = ensureToolSourcesRoot(ctx.store.dataDir);
        const toolInput = publishVibeMicroTool({
          rootToolsDir,
          rootSourcesDir,
          slug,
          title,
          description,
          ui,
          inputSchema,
          permissions,
          code,
          authorAgentId: grant.agent.id,
          showInLauncher,
        });
        if (args.projectId !== undefined) {
          toolInput.projectId = typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : null;
        }
        if (typeof args.scopeMode === "string" && ["global", "project", "project_bound"].includes(args.scopeMode)) {
          toolInput.scopeMode = args.scopeMode as ToolScopeMode;
        }
        if (toolInput.id) ctx.callbacks.onToolChanged?.(toolInput.id);
        const saved = ws.upsertTool(toolInput);
        const latestAuthorAgent = ws.findAgent(grant.agentId) ?? grant.agent;
        if (
          !latestAuthorAgent.extensionIds.includes("*")
          && !latestAuthorAgent.extensionIds.includes(saved.id)
          && !latestAuthorAgent.extensionIds.includes(saved.slug)
        ) {
          const nextExtensionIds = [...latestAuthorAgent.extensionIds, saved.id];
          ws.setAgentExtensions(latestAuthorAgent.id, nextExtensionIds);
          grant.agent.extensionIds = nextExtensionIds;
        }
        ctx.callbacks.onMatterChanged?.(grant.channelId);
        const { toolUrl, cardSnippet } = buildToolCardSnippet(saved);
        const dataDir = resolveToolDataDir(join(ctx.store.dataDir, MICRO_TOOL_DATA_DIR_NAME), saved.slug);
        return {
          saved: true,
          tool: {
            id: saved.id,
            slug: saved.slug,
            title: saved.title,
            description: saved.description,
            scopeMode: saved.scopeMode ?? (saved.projectId ? "project" : "global"),
            ...(saved.projectId ? { projectId: saved.projectId } : {}),
            hasCustomView: saved.hasCustomView,
            showInLauncher: saved.showInLauncher,
            permissions: saved.permissions,
            ...(saved.sourceRef ? { sourceDir: saved.sourceRef } : {}),
            ...(saved.packageDir ? { packageDir: saved.packageDir } : {}),
            dataDir,
          },
          toolUrl,
          cardSnippet,
        };
      }

      case "keyline_import_tool_package": {
        const source = resolveToolPackageSource(grant, args);
        const existingTools = ws.listTools();
        const preview = inspectMicroToolImport(
          source.kind === "directory"
            ? { kind: "directory", sourceDir: source.sourceDir }
            : { kind: "archive", data: source.data },
          existingTools,
        );
        const existing = existingTools.find((t) => t.id === preview.id || t.slug === preview.slug);
        const needsApproval = requiresToolImportApproval(preview, existing, grant.agent.id);
        if (needsApproval) {
          const decision = await ctx.callbacks.requestApproval({
            channelId: grant.channelId,
            taskId: grant.taskId,
            runId: grant.runId,
            agentId: grant.agentId,
            actionKind: "tool_publish",
            title: preview.isUpgrade
              ? `允许「${grant.agent.name}」升级工具「${preview.title}」(v${preview.version})？`
              : `允许「${grant.agent.name}」安装工具「${preview.title}」(v${preview.version})？`,
            detail: {
              toolName: `${preview.title} (${preview.slug})`,
              toolId: preview.id,
              slug: preview.slug,
              version: preview.version,
              format: preview.format,
              isUpgrade: preview.isUpgrade,
              ...(preview.existingVersion ? { existingVersion: preview.existingVersion } : {}),
              riskLevel: preview.riskLevel,
              permissions: preview.permissions,
              ...(preview.exec?.scripts?.length ? { execScripts: preview.exec.scripts } : {}),
              ...(preview.exec?.commands?.length ? { execCommands: preview.exec.commands } : {}),
              ...(source.displayPath ? { paths: [source.displayPath] } : {}),
              reason: formatToolImportApprovalReason(preview),
            },
          });
          if (decision !== "approved") {
            return {
              installed: false,
              approved: false,
              preview: {
                id: preview.id,
                slug: preview.slug,
                title: preview.title,
                version: preview.version,
                riskLevel: preview.riskLevel,
                permissions: preview.permissions,
              },
              message: "用户未批准安装该工具包，已取消导入。",
            };
          }
        }

        const rootToolsDir = join(ctx.store.dataDir, "micro-tools");
        const explicitSourceKind = args.sourceKind === "agent_authored" || args.sourceKind === "community_package"
          ? args.sourceKind
          : undefined;
        const resolvedSourceKind = explicitSourceKind ?? (source.kind === "directory" ? "agent_authored" : "community_package");
        const authorAgentId = resolvedSourceKind === "agent_authored" ? grant.agent.id : undefined;
        const toolInput = source.kind === "directory"
          ? importMicroToolPackage(source.sourceDir, rootToolsDir, resolvedSourceKind, authorAgentId)
          : importMicroToolArchive(source.data, rootToolsDir, resolvedSourceKind, authorAgentId);
        if (typeof args.showInLauncher === "boolean") {
          toolInput.showInLauncher = args.showInLauncher;
        }
        if (args.projectId !== undefined) {
          toolInput.projectId = typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : null;
        }
        if (typeof args.scopeMode === "string" && ["global", "project", "project_bound"].includes(args.scopeMode)) {
          toolInput.scopeMode = args.scopeMode as ToolScopeMode;
        }
        if (toolInput.id) ctx.callbacks.onToolChanged?.(toolInput.id);
        const saved = ws.upsertTool(toolInput);

        if (args.enableForSelf !== false) {
          const latestAgent = ws.getAgent(grant.agentId) ?? grant.agent;
          if (!latestAgent.extensionIds.includes("*") && !latestAgent.extensionIds.includes(saved.id) && !latestAgent.extensionIds.includes(saved.slug)) {
            const nextExtensionIds = [...latestAgent.extensionIds, saved.id];
            ws.setAgentExtensions(latestAgent.id, nextExtensionIds);
            grant.agent.extensionIds = nextExtensionIds;
          }
        }

        ctx.callbacks.onMatterChanged?.(grant.channelId);
        const { toolUrl, cardSnippet } = buildToolCardSnippet(saved, preview.isUpgrade ? "打开已升级工具" : "打开工具");
        const dataDir = resolveToolDataDir(join(ctx.store.dataDir, MICRO_TOOL_DATA_DIR_NAME), saved.slug);
        const existingSourceDir = saved.sourceRef && existsSync(saved.sourceRef) ? saved.sourceRef : undefined;
        return {
          installed: true,
          approved: true,
          upgraded: preview.isUpgrade,
          tool: {
            id: saved.id,
            slug: saved.slug,
            title: saved.title,
            description: saved.description,
            version: saved.version,
            sourceKind: saved.sourceKind,
            scopeMode: saved.scopeMode ?? (saved.projectId ? "project" : "global"),
            ...(saved.projectId ? { projectId: saved.projectId } : {}),
            hasCustomView: saved.hasCustomView,
            showInLauncher: saved.showInLauncher,
            permissions: saved.permissions,
            ...(existingSourceDir ? { sourceDir: existingSourceDir } : {}),
            packageDir: saved.packageDir,
            dataDir,
          },
          toolUrl,
          cardSnippet,
        };
      }

      case "keyline_export_tool_package": {
        const toolId = String(args.toolId ?? "").trim();
        if (!toolId) throw new Error("请提供要导出的工具标识（toolId 或 slug）。");
        const tool = ws.getTool(toolId);
        const exported = exportMicroToolPackage(tool);
        const rawBytes = Buffer.from(exported.archiveBase64, "base64");
        if (typeof args.outputPath === "string" && args.outputPath.trim()) {
          const resolvedTarget = resolveGrantPath(grant, args.outputPath);
          let destFile = resolvedTarget;
          if (existsSync(resolvedTarget) && statSync(resolvedTarget).isDirectory()) {
            destFile = join(resolvedTarget, exported.filename);
          } else {
            mkdirSync(dirname(destFile), { recursive: true });
          }
          writeFileSync(destFile, rawBytes);
          return {
            exported: true,
            toolId: tool.id,
            slug: tool.slug,
            format: exported.format,
            filename: exported.filename,
            path: destFile,
            fileCount: exported.fileCount,
            sizeBytes: exported.sizeBytes,
          };
        }
        const artifact = ctx.store.putArtifact(grant.runId, exported.filename, "application/zip", rawBytes);
        ctx.callbacks.onMatterChanged?.(grant.channelId);
        return {
          exported: true,
          toolId: tool.id,
          slug: tool.slug,
          format: exported.format,
          filename: exported.filename,
          fileCount: exported.fileCount,
          sizeBytes: exported.sizeBytes,
          artifactId: artifact.id,
          previewLink: `keyline://artifact/${artifact.id}`,
        };
      }

      case "keyline_manage_tool": {
        const toolId = String(args.toolId ?? "").trim();
        const action = String(args.action ?? "").trim();
        if (!toolId) throw new Error("请提供工具标识（toolId 或 slug）。");
        const existing = ws.getTool(toolId);
        if (action === "enable" || action === "disable") {
          const enabled = action === "enable";
          if (!enabled) ctx.callbacks.onToolChanged?.(existing.id);
          const updated = ws.setToolEnabled(existing.id, enabled);
          ctx.callbacks.onMatterChanged?.(grant.channelId);
          return {
            updated: true,
            tool: { id: updated.id, slug: updated.slug, title: updated.title, enabled: updated.enabled, showInLauncher: updated.showInLauncher },
          };
        }
        if (action === "set_launcher") {
          if (typeof args.showInLauncher !== "boolean") {
            throw new Error("action='set_launcher' 时必须提供布尔参数 showInLauncher。");
          }
          const updated = ws.setToolLauncherVisibility(existing.id, args.showInLauncher);
          ctx.callbacks.onMatterChanged?.(grant.channelId);
          return {
            updated: true,
            tool: { id: updated.id, slug: updated.slug, title: updated.title, enabled: updated.enabled, showInLauncher: updated.showInLauncher },
          };
        }
        if (action === "set_project") {
          const nextProjectId = typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : null;
          ctx.callbacks.onToolChanged?.(existing.id);
          const updated = ws.setToolProject(existing.id, nextProjectId);
          ctx.callbacks.onMatterChanged?.(grant.channelId);
          return {
            updated: true,
            tool: {
              id: updated.id,
              slug: updated.slug,
              title: updated.title,
              scopeMode: updated.scopeMode ?? (updated.projectId ? "project" : "global"),
              ...(updated.projectId ? { projectId: updated.projectId } : {}),
              enabled: updated.enabled,
              showInLauncher: updated.showInLauncher,
            },
          };
        }
        if (action === "set_scope") {
          const rawScope = typeof args.scopeMode === "string" ? args.scopeMode.trim() : "";
          if (!["global", "project", "project_bound"].includes(rawScope)) {
            throw new Error("action='set_scope' 时必须提供有效的 scopeMode（global | project | project_bound）。");
          }
          const nextProjectId = typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : null;
          ctx.callbacks.onToolChanged?.(existing.id);
          const updated = ws.setToolScope(existing.id, rawScope as ToolScopeMode, nextProjectId);
          ctx.callbacks.onMatterChanged?.(grant.channelId);
          return {
            updated: true,
            tool: {
              id: updated.id,
              slug: updated.slug,
              title: updated.title,
              scopeMode: updated.scopeMode ?? "global",
              ...(updated.projectId ? { projectId: updated.projectId } : {}),
              enabled: updated.enabled,
              showInLauncher: updated.showInLauncher,
            },
          };
        }
        if (action === "delete") {
          if (existing.sourceKind === "builtin") {
            throw new Error(`「${existing.title}」为 Keyline 内置工具，不支持删除（可通过 action='disable' 停用）。`);
          }
          const purgeData = args.purgeData === true;
          const decision = await ctx.callbacks.requestApproval({
            channelId: grant.channelId,
            taskId: grant.taskId,
            runId: grant.runId,
            agentId: grant.agentId,
            actionKind: "tool_publish",
            title: `允许「${grant.agent.name}」删除工具「${existing.title}」？`,
            detail: {
              toolName: `${existing.title} (${existing.slug})`,
              toolId: existing.id,
              purgeData,
              reason: purgeData
                ? `将卸载工具「${existing.title}」并清空其托管数据目录`
                : `将卸载工具「${existing.title}」（保留数据目录）`,
            },
          });
          if (decision !== "approved") {
            return { deleted: false, approved: false, message: "用户未批准删除该工具。" };
          }
          ctx.callbacks.onToolChanged?.(existing.id);
          const res = ws.deleteTool(existing.id);
          if (res.deleted) {
            removeToolPackageDir(join(ctx.store.dataDir, "micro-tools"), existing.slug);
            if (purgeData) {
              clearToolDataDir(join(ctx.store.dataDir, "micro-tools-data"), existing.id, existing.slug);
            }
          }
          ctx.callbacks.onMatterChanged?.(grant.channelId);
          return { deleted: res.deleted, approved: true, purgedData: Boolean(res.deleted && purgeData) };
        }
        throw new Error(`不支持的工具管理动作：${action}`);
      }

      case "keyline_list_plugins": {
        if (!ctx.callbacks.onListPlugins) {
          throw new Error("当前宿主环境未启用插件管理能力。");
        }
        const plugins = ctx.callbacks.onListPlugins().map((p) => formatMcpPluginSummary(p));
        return { count: plugins.length, plugins };
      }

      case "keyline_inspect_plugin": {
        if (!ctx.callbacks.onInspectPlugin) {
          throw new Error("当前宿主环境未启用插件管理能力。");
        }
        const { source, displayPath } = resolveMcpPluginSource(grant, args);
        const preview = ctx.callbacks.onInspectPlugin(source);
        return {
          ...(displayPath ? { sourcePath: displayPath } : {}),
          preview: formatMcpPluginPreview(preview),
        };
      }

      case "keyline_install_plugin": {
        if (!ctx.callbacks.onInspectPlugin || !ctx.callbacks.onInstallPlugin) {
          throw new Error("当前宿主环境未启用插件管理能力。");
        }
        const { source, displayPath } = resolveMcpPluginSource(grant, args);
        const enable = args.enable !== false;
        const userReason = typeof args.reason === "string" && args.reason.trim()
          ? boundText(args.reason.trim(), 240)
          : undefined;
        const preview = ctx.callbacks.onInspectPlugin(source);
        const approvalReasonParts: string[] = [];
        if (userReason) approvalReasonParts.push(userReason);
        approvalReasonParts.push(
          preview.isUpgrade
            ? `升级现有插件（v${preview.existingVersion ?? "?"} → v${preview.version}）`
            : `全新安装插件（v${preview.version}）`,
        );
        approvalReasonParts.push(
          preview.permissions.length > 0
            ? `申请权限：${preview.permissions.join("、")}`
            : "申请权限：无额外权限",
        );
        if (preview.elevatedPermissions.length > 0) {
          approvalReasonParts.push(`高权限：${preview.elevatedPermissions.join("、")}`);
        }
        if (preview.riskNotice) {
          approvalReasonParts.push(`风险说明：${preview.riskNotice}`);
        }
        approvalReasonParts.push(
          `包内文件：${preview.fileCount} 个 · ${preview.checksumVerified ? "SHA-256 校验通过" : "未含 SHA-256 校验"} · 安装后${enable ? "立即启用" : "暂不启用"}`,
        );

        const decision = await ctx.callbacks.requestApproval({
          channelId: grant.channelId,
          taskId: grant.taskId,
          runId: grant.runId,
          agentId: grant.agentId,
          actionKind: "tool_publish",
          title: preview.isUpgrade
            ? `允许「${grant.agent.name}」升级插件「${preview.name}」(v${preview.version})？`
            : `允许「${grant.agent.name}」安装插件「${preview.name}」(v${preview.version})？`,
          detail: {
            toolName: `${preview.name} (${preview.slug})`,
            pluginSlug: preview.slug,
            pluginName: preview.name,
            version: preview.version,
            format: preview.format,
            isUpgrade: preview.isUpgrade,
            ...(preview.existingVersion ? { existingVersion: preview.existingVersion } : {}),
            riskLevel: preview.riskLevel,
            permissions: preview.permissions,
            elevatedPermissions: preview.elevatedPermissions,
            ...(preview.riskNotice ? { riskNotice: preview.riskNotice } : {}),
            checksumVerified: preview.checksumVerified,
            supportsSidecar: preview.supportsSidecar,
            ...(preview.sidecarCommand ? { sidecarCommand: preview.sidecarCommand } : {}),
            contributionSummary: preview.contributionSummary,
            enable,
            ...(displayPath ? { paths: [displayPath] } : {}),
            reason: approvalReasonParts.join("；"),
          },
        });
        if (decision !== "approved") {
          return {
            installed: false,
            approved: false,
            preview: formatMcpPluginPreview(preview),
            message: "用户未批准安装该插件，已取消安装。",
          };
        }

        const saved = await ctx.callbacks.onInstallPlugin({ ...source, enable });
        ctx.callbacks.onMatterChanged?.(grant.channelId);
        return {
          installed: true,
          approved: true,
          upgraded: preview.isUpgrade,
          plugin: formatMcpPluginSummary(saved),
        };
      }

      case "keyline_toggle_plugin": {
        if (!ctx.callbacks.onListPlugins || !ctx.callbacks.onTogglePlugin) {
          throw new Error("当前宿主环境未启用插件管理能力。");
        }
        const slug = String(args.slug ?? "").trim();
        if (!slug) throw new Error("请提供插件标识（slug）。");
        if (typeof args.enabled !== "boolean") {
          throw new Error("请提供布尔参数 enabled（true 启用 / false 停用）。");
        }
        const existing = ctx.callbacks.onListPlugins().find((p) => p.slug === slug);
        if (!existing) {
          throw new Error(`未找到已安装的插件：${slug}`);
        }
        const userReason = typeof args.reason === "string" && args.reason.trim()
          ? boundText(args.reason.trim(), 240)
          : undefined;
        const isElevated = existing.manifest.riskLevel === "elevated"
          || existing.manifest.runtime.permissions.some((perm) => KEYLINE_PLUGIN_ELEVATED_PERMISSIONS.includes(perm));
        if (args.enabled && !existing.enabled && isElevated) {
          const decision = await ctx.callbacks.requestApproval({
            channelId: grant.channelId,
            taskId: grant.taskId,
            runId: grant.runId,
            agentId: grant.agentId,
            actionKind: "tool_publish",
            title: `允许「${grant.agent.name}」启用高权限插件「${existing.manifest.name}」(v${existing.manifest.version})？`,
            detail: {
              toolName: `${existing.manifest.name} (${existing.slug})`,
              pluginSlug: existing.slug,
              pluginName: existing.manifest.name,
              version: existing.manifest.version,
              riskLevel: existing.manifest.riskLevel,
              permissions: existing.manifest.runtime.permissions,
              ...(existing.manifest.riskNotice ? { riskNotice: existing.manifest.riskNotice } : {}),
              reason: userReason
                ? `${userReason}；启用高权限插件将启动其宿主进程与声明能力`
                : `启用高权限插件「${existing.manifest.name}」（权限：${existing.manifest.runtime.permissions.join("、") || "无"}）`,
            },
          });
          if (decision !== "approved") {
            return {
              updated: false,
              approved: false,
              plugin: formatMcpPluginSummary(existing),
              message: "用户未批准启用该高权限插件。",
            };
          }
        }
        const updated = await ctx.callbacks.onTogglePlugin(slug, args.enabled);
        ctx.callbacks.onMatterChanged?.(grant.channelId);
        return {
          updated: true,
          approved: true,
          plugin: formatMcpPluginSummary(updated),
        };
      }

      case "keyline_uninstall_plugin": {
        if (!ctx.callbacks.onListPlugins || !ctx.callbacks.onUninstallPlugin) {
          throw new Error("当前宿主环境未启用插件管理能力。");
        }
        const slug = String(args.slug ?? "").trim();
        if (!slug) throw new Error("请提供要卸载的插件标识（slug）。");
        const existing = ctx.callbacks.onListPlugins().find((p) => p.slug === slug);
        if (!existing) {
          throw new Error(`未找到已安装的插件：${slug}`);
        }
        const purgeData = args.purgeData === true;
        const userReason = typeof args.reason === "string" && args.reason.trim()
          ? boundText(args.reason.trim(), 240)
          : undefined;
        const decision = await ctx.callbacks.requestApproval({
          channelId: grant.channelId,
          taskId: grant.taskId,
          runId: grant.runId,
          agentId: grant.agentId,
          actionKind: "tool_publish",
          title: `允许「${grant.agent.name}」卸载插件「${existing.manifest.name}」？`,
          detail: {
            toolName: `${existing.manifest.name} (${existing.slug})`,
            pluginSlug: existing.slug,
            pluginName: existing.manifest.name,
            version: existing.manifest.version,
            purgeData,
            reason: [
              ...(userReason ? [userReason] : []),
              purgeData
                ? `将停止并卸载插件「${existing.manifest.name}」，并永久清空其托管数据目录`
                : `将停止并卸载插件「${existing.manifest.name}」（保留插件数据目录）`,
            ].join("；"),
          },
        });
        if (decision !== "approved") {
          return {
            uninstalled: false,
            approved: false,
            slug,
            message: "用户未批准卸载该插件。",
          };
        }
        const res = await ctx.callbacks.onUninstallPlugin(slug, { purgeData });
        ctx.callbacks.onMatterChanged?.(grant.channelId);
        return {
          uninstalled: res.removed,
          approved: true,
          slug,
          purgedData: Boolean(res.removed && purgeData),
        };
      }

      case "keyline_inspect_pack": {
        if (!ctx.callbacks.onInspectPack) {
          throw new Error("当前宿主环境未启用合集包管理能力。");
        }
        const { source, displayPath } = resolveMcpPackSource(grant, args);
        const inspected = await ctx.callbacks.onInspectPack(source);
        return {
          source: inspected.source,
          ...(displayPath || inspected.archivePath ? { archivePath: displayPath ?? inspected.archivePath } : {}),
          preview: formatMcpPackPreview(inspected.preview),
        };
      }

      case "keyline_install_pack": {
        if (!ctx.callbacks.onInspectPack || !ctx.callbacks.onInstallPack) {
          throw new Error("当前宿主环境未启用合集包管理能力。");
        }
        const { source, displayPath } = resolveMcpPackSource(grant, args);
        const conflictMode: KpackConflictMode = args.conflictMode === "overwrite" || args.conflictMode === "skip"
          ? args.conflictMode
          : "rename_copy";
        const toOptStrList = (v: unknown) =>
          Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : undefined;
        const userReason = typeof args.reason === "string" && args.reason.trim()
          ? boundText(args.reason.trim(), 240)
          : undefined;

        const inspected = await ctx.callbacks.onInspectPack(source);
        const previewSummary = formatMcpPackPreview(inspected.preview);
        const m = inspected.preview.manifest;
        const c = m.counts;
        const sec = m.securitySummary;
        const reasonParts: string[] = [];
        if (userReason) reasonParts.push(userReason);
        reasonParts.push(
          `包含：插件 ${c.plugins ?? 0} · 小工具 ${c.tools} · 伙伴 ${c.partners} · 流程 ${c.playbooks} · 技能 ${c.skills} · 自动化 ${c.automations}`,
        );
        if ((sec.pluginPermissions?.length ?? 0) > 0) {
          reasonParts.push(`插件权限：${sec.pluginPermissions!.join("、")}`);
        }
        if (sec.elevatedToolPermissions.length > 0) {
          reasonParts.push(`小工具高权限：${sec.elevatedToolPermissions.join("、")}`);
        }
        if (sec.toolExecCommands.length > 0) {
          reasonParts.push(`外部命令白名单：${sec.toolExecCommands.join("、")}`);
        }
        reasonParts.push(`冲突策略：${conflictMode} · ${inspected.preview.checksumVerified ? "SHA-256 校验通过" : "未含 SHA-256 校验"}`);

        const decision = await ctx.callbacks.requestApproval({
          channelId: grant.channelId,
          taskId: grant.taskId,
          runId: grant.runId,
          agentId: grant.agentId,
          actionKind: "tool_publish",
          title: `允许「${grant.agent.name}」安装合集包「${m.title}」(v${m.version})？`,
          detail: {
            toolName: `${m.title} (${m.slug})`,
            packSlug: m.slug,
            packTitle: m.title,
            version: m.version,
            counts: c,
            securitySummary: sec,
            conflicts: inspected.preview.conflicts,
            conflictMode,
            checksumVerified: inspected.preview.checksumVerified,
            ...(displayPath ? { paths: [displayPath] } : {}),
            reason: reasonParts.join("；"),
          },
        });
        if (decision !== "approved") {
          return {
            installed: false,
            approved: false,
            preview: previewSummary,
            message: "用户未批准安装该合集包，已取消安装。",
          };
        }

        const result = await ctx.callbacks.onInstallPack({
          ...source,
          conflictMode,
          selectedPartnerKeys: toOptStrList(args.selectedPartnerKeys),
          selectedPlaybookKeys: toOptStrList(args.selectedPlaybookKeys),
          selectedToolSlugs: toOptStrList(args.selectedToolSlugs),
          selectedSkillIds: toOptStrList(args.selectedSkillIds),
          selectedAutomationKeys: toOptStrList(args.selectedAutomationKeys),
          selectedPluginSlugs: toOptStrList(args.selectedPluginSlugs),
        });
        ctx.callbacks.onMatterChanged?.(grant.channelId);
        return {
          installed: true,
          approved: true,
          result,
        };
      }

      case "skill_list": {
        const latestAgent = ws.getAgent(grant.agentId) ?? grant.agent;
        const selfSkills = new Set(latestAgent.skillIds);
        const isAdmin = Boolean(latestAgent.mcpPolicy.partnerAdmin);
        const skills = ctx.store.skills.list().map((s) => ({
          id: s.id,
          name: s.name,
          description: s.description,
          enabled: s.enabled,
          source: s.source,
          fileCount: s.fileCount,
          resourceSummary: s.resourceSummary,
          files: s.files.map((f) => f.relativePath),
          boundToSelf: selfSkills.has(s.id)
            || (s.source === "builtin" && (!isBuiltinAdminOnlySkill(s.id) || isAdmin)),
          ...(s.upstream ? {
            upstream: {
              kind: s.upstream.kind,
              source: s.upstream.repoSlug ?? s.upstream.repoUrl,
              ...(s.upstream.installedVersion ? { installedVersion: s.upstream.installedVersion } : {}),
              ...(s.upstream.upstreamVersion ? { upstreamVersion: s.upstream.upstreamVersion } : {}),
              updateAvailable: s.upstream.updateAvailable,
              localModified: s.upstream.localModified,
            },
          } : {}),
        }));
        const includeLocal = args.includeLocal === true;
        return {
          skills,
          ...(includeLocal ? {
            localSkills: discoverLocalFilesystemSkills().map((item) => ({
              id: item.id,
              name: item.name,
              description: item.description,
              sourceDir: item.sourceDir,
              sourcePath: item.sourcePath,
              packageDir: item.packageDir,
              fileCount: item.fileCount,
              resourceSummary: item.resourceSummary,
            })),
          } : {}),
        };
      }

      case "skill_read": {
        const id = String(args.id ?? "").trim();
        if (!id) throw new Error("请提供要读取的技能标识（id）。");
        const skill = ctx.store.skills.get(id);
        if (!skill || !skill.enabled) {
          throw new Error(`技能「${id}」不存在或已停用。`);
        }
        const filePath = typeof args.filePath === "string" && args.filePath.trim()
          ? args.filePath.trim()
          : "SKILL.md";
        const offset = typeof args.offset === "number" && Number.isSafeInteger(args.offset) && args.offset >= 0
          ? args.offset
          : 0;
        const file = ctx.store.skills.readPackageFile(id, filePath, offset);
        const isOwner = (grant.externalTrustScope ?? "owner") === "owner";
        const content = !file.isBinary && isOwner && skill.source === "builtin"
          ? renderSkillTemplateVars(file.content, ctx.skillTemplateVars())
          : file.content;
        return {
          id: skill.id,
          name: skill.name,
          source: skill.source,
          filePath: file.relativePath,
          isBinary: file.isBinary,
          size: file.size,
          offset: file.offset,
          nextOffset: file.nextOffset,
          content,
          files: skill.files.map((f) => f.relativePath),
        };
      }

      case "skill_search_remote": {
        const query = String(args.query ?? "").trim();
        if (!query) throw new Error("请提供搜索关键词或仓库/SkillHub 链接。");
        const limit = typeof args.limit === "number" && Number.isSafeInteger(args.limit)
          ? Math.min(Math.max(1, args.limit), 25)
          : 10;
        const result = await ctx.store.skillSync.browseOrSearchRemote(query, { limit, forceRefresh: true });
        return {
          sourceKind: result.sourceKind ?? "skillhub",
          total: result.total ?? result.items.length,
          items: result.items.slice(0, limit).map((item) => ({
            id: item.id,
            ...(item.slug ? { slug: item.slug } : {}),
            name: item.name,
            description: item.description,
            sourceKind: item.sourceKind ?? result.sourceKind,
            ...(item.version ? { version: item.version } : {}),
            ...(typeof item.downloads === "number" ? { downloads: item.downloads } : {}),
            ...(item.publisher ? { publisher: item.publisher } : {}),
            ...(item.securityStatus ? { securityStatus: item.securityStatus } : {}),
            repoUrl: item.repoUrl,
            subpath: item.subpath,
            installed: item.installed,
            updateAvailable: item.updateAvailable,
          })),
        };
      }

      case "skill_install": {
        const target = String(args.target ?? "").trim();
        if (!target) throw new Error("请提供要安装的技能标识（如 SkillHub slug、@namespace/slug、GitHub 链接或本地目录）。");
        const source = (args.source === "skillhub" || args.source === "git" || args.source === "local")
          ? args.source
          : "auto";
        const subpath = typeof args.subpath === "string" && args.subpath.trim() ? args.subpath.trim() : undefined;
        const ref = typeof args.ref === "string" && args.ref.trim() ? args.ref.trim() : undefined;
        const requestedAgentId = typeof args.agentId === "string" && args.agentId.trim()
          ? args.agentId.trim()
          : undefined;
        if (requestedAgentId && requestedAgentId !== grant.agentId && !grant.agent.mcpPolicy.partnerAdmin) {
          throw new Error("只有拥有伙伴管理权限的伙伴才能为其他伙伴绑定技能。");
        }

        const installed = await ctx.store.skillSync.installFromAny({
          target,
          source,
          subpath,
          ref,
          replace: args.replace !== false,
        });
        if ("conflict" in installed) return installed;

        const targetAgentId = requestedAgentId ?? (args.bindToSelf !== false ? grant.agentId : undefined);
        let boundAgentId: string | undefined;
        let runtimeSkillPath: string | undefined;
        if (targetAgentId) {
          const targetAgent = ws.getAgent(targetAgentId);
          if (targetAgent) {
            const nextSkillIds = targetAgent.skillIds.includes(installed.id)
              ? targetAgent.skillIds
              : [...targetAgent.skillIds, installed.id];
            const updatedAgent = ws.upsertAgent({
              id: targetAgent.id,
              orgId: targetAgent.orgId,
              name: targetAgent.name,
              skillIds: nextSkillIds,
            });
            boundAgentId = updatedAgent.id;
            const synced = ctx.syncPartnerSkills(updatedAgent);
            runtimeSkillPath = synced.find((s) => s.id === installed.id)?.path;
          }
        }
        ctx.callbacks.onMatterChanged?.(grant.channelId);
        return {
          installed: true,
          boundAgentId,
          ...(runtimeSkillPath ? { runtimeSkillPath } : {}),
          skill: {
            id: installed.id,
            name: installed.name,
            description: installed.description,
            fileCount: installed.fileCount,
            files: installed.files.map((f) => f.relativePath),
            ...(installed.upstream ? {
              upstream: {
                kind: installed.upstream.kind,
                source: installed.upstream.repoSlug ?? installed.upstream.repoUrl,
                version: installed.upstream.installedVersion ?? installed.upstream.installedCommitSha.slice(0, 7),
              },
            } : {}),
          },
        };
      }

      case "skill_bind": {
        const skillId = String(args.skillId ?? "").trim();
        if (!skillId) throw new Error("请提供技能标识（skillId）。");
        const skill = ctx.store.skills.get(skillId);
        if (!skill) throw new Error(`技能「${skillId}」尚未安装，请先调用 skill_install 安装。`);
        const requestedAgentId = typeof args.agentId === "string" && args.agentId.trim()
          ? args.agentId.trim()
          : grant.agentId;
        if (requestedAgentId !== grant.agentId && !grant.agent.mcpPolicy.partnerAdmin) {
          throw new Error("只有拥有伙伴管理权限的伙伴才能修改其他伙伴的技能绑定。");
        }
        const targetAgent = ws.getAgent(requestedAgentId);
        if (!targetAgent) throw new Error("找不到指定的伙伴。");
        const shouldEnable = args.enabled !== false;
        if (skill.source === "builtin") {
          if (!shouldEnable) {
            throw new Error("内置技能默认对所有伙伴开启，不可解绑或关闭。");
          }
          return {
            agentId: targetAgent.id,
            skillId,
            bound: true,
            builtinAlwaysEnabled: true,
            skillIds: targetAgent.skillIds,
          };
        }
        const nextSkillIds = shouldEnable
          ? (targetAgent.skillIds.includes(skillId) ? targetAgent.skillIds : [...targetAgent.skillIds, skillId])
          : targetAgent.skillIds.filter((id) => id !== skillId);
        const updatedAgent = ws.upsertAgent({
          id: targetAgent.id,
          orgId: targetAgent.orgId,
          name: targetAgent.name,
          skillIds: nextSkillIds,
        });
        ctx.syncPartnerSkills(updatedAgent);
        ctx.callbacks.onMatterChanged?.(grant.channelId);
        return {
          agentId: updatedAgent.id,
          skillId,
          bound: shouldEnable,
          skillIds: updatedAgent.skillIds,
        };
      }

      case "skill_check_updates": {
        const ids = Array.isArray(args.ids)
          ? args.ids.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          : undefined;
        const result = await ctx.store.skillSync.checkForUpdates({
          ids,
          force: args.force !== false,
        });
        const outdated = ctx.store.skills.list()
          .filter((s) => s.upstream?.updateAvailable)
          .map((s) => ({
            id: s.id,
            name: s.name,
            kind: s.upstream!.kind,
            source: s.upstream!.repoSlug ?? s.upstream!.repoUrl,
            installedVersion: s.upstream!.installedVersion ?? s.upstream!.installedCommitSha.slice(0, 7),
            upstreamVersion: s.upstream!.upstreamVersion ?? s.upstream!.upstreamCommitSha?.slice(0, 7),
            changelog: s.upstream!.upstreamCommitMessage,
            localModified: s.upstream!.localModified,
          }));
        ctx.callbacks.onMatterChanged?.(grant.channelId);
        return {
          checkedCount: result.checkedCount,
          outdatedCount: outdated.length,
          outdated,
          errors: result.errors,
        };
      }

      case "skill_sync": {
        const syncAll = args.syncAll === true;
        const targetId = typeof args.id === "string" && args.id.trim() ? args.id.trim() : undefined;
        const syncBoundWorkspaces = (updatedIds: readonly string[]) => {
          if (!updatedIds.length) return;
          const updatedSet = new Set(updatedIds);
          for (const partner of ws.listAgents(false, grant.agent.orgId)) {
            if (!partner.skillIds.some((sid) => updatedSet.has(sid))) continue;
            ctx.syncPartnerSkills(partner);
          }
        };

        if (syncAll) {
          const batch = await ctx.store.skillSync.syncAllOutdatedSkills();
          syncBoundWorkspaces(batch.updatedIds);
          ctx.callbacks.onMatterChanged?.(grant.channelId);
          return batch;
        }
        if (!targetId) throw new Error("请指定要同步的技能 id，或传入 syncAll=true 同步全部有更新的技能。");
        const synced = await ctx.store.skillSync.syncSkillFromUpstream(targetId, {
          forceOverwriteLocal: args.forceOverwriteLocal === true,
        });
        if ("localConflict" in synced) return synced;
        syncBoundWorkspaces([synced.id]);
        ctx.callbacks.onMatterChanged?.(grant.channelId);
        return {
          synced: true,
          skill: {
            id: synced.id,
            name: synced.name,
            fileCount: synced.fileCount,
            version: synced.upstream?.installedVersion ?? synced.upstream?.installedCommitSha.slice(0, 7),
          },
        };
      }


      case "mcp_server_list": {
        const selfIds = new Set(grant.agent.mcpPolicy.serverIds ?? []);
        const servers = ws.listMcpServers(args.enabledOnly === true).map((srv) => ({
          id: srv.id,
          name: srv.name,
          transport: srv.transport,
          ...(srv.command ? { command: srv.command } : {}),
          args: srv.args,
          ...(srv.url ? { url: srv.url } : {}),
          envKeys: srv.envKeys,
          headerKeys: Object.keys(srv.headers ?? {}),
          enabled: srv.enabled,
          boundToSelf: selfIds.has(srv.id),
        }));
        return { servers };
      }

      case "mcp_server_test": {
        if (!ctx.callbacks.onMcpServerTest) {
          throw new Error("当前运行环境未挂载 MCP 连通性测试回调。");
        }
        const serverId = typeof args.id === "string" && args.id.trim() ? args.id.trim() : undefined;
        if (serverId) {
          const existing = ws.getMcpServer(serverId);
          return ctx.callbacks.onMcpServerTest({
            id: existing.id,
            transport: existing.transport,
            command: existing.command,
            args: existing.args,
            url: existing.url,
            env: existing.env,
            headers: existing.headers,
          });
        }
        return ctx.callbacks.onMcpServerTest(args);
      }

      case "skill_manage": {
        const id = String(args.id ?? "").trim();
        const action = String(args.action ?? "").trim();
        if (!id) throw new Error("请提供技能标识（id）。");
        const syncBoundWorkspacesForSkill = () => {
          for (const partner of ws.listAgents(false, grant.agent.orgId)) {
            if (!partner.skillIds.includes(id)) continue;
            ctx.syncPartnerSkills(partner);
          }
        };
        if (action === "enable" || action === "disable") {
          const updated = ctx.store.skills.setEnabled(id, action === "enable");
          syncBoundWorkspacesForSkill();
          ctx.callbacks.onMatterChanged?.(grant.channelId);
          return { updated: true, skill: { id: updated.id, name: updated.name, enabled: updated.enabled } };
        }
        if (action === "remove") {
          const existing = ctx.store.skills.list().find((s) => s.id === id);
          if (!existing) throw new Error(`未找到技能：${id}`);
          const decision = await ctx.callbacks.requestApproval({
            channelId: grant.channelId,
            taskId: grant.taskId,
            runId: grant.runId,
            agentId: grant.agentId,
            actionKind: "extension_write",
            title: `允许「${grant.agent.name}」移除共享技能「${existing.name}」？`,
            detail: {
              toolName: "skill_manage",
              skillId: existing.id,
              reason: `将从 Keyline 共享技能库移除技能「${existing.name} (${existing.id})」`,
            },
          });
          if (decision !== "approved") {
            return { removed: false, approved: false, message: "用户未批准移除该技能。" };
          }
          const removed = ctx.store.skills.remove(id);
          syncBoundWorkspacesForSkill();
          ctx.callbacks.onMatterChanged?.(grant.channelId);
          return { removed: true, approved: true, result: removed };
        }
        throw new Error(`不支持的技能管理操作：${action}`);
      }

      case "skill_upsert": {
        const sourceDir = typeof args.sourceDir === "string" && args.sourceDir.trim() ? args.sourceDir.trim() : undefined;
        let saved;
        if (sourceDir) {
          const imported = ctx.store.skills.importDirectory(sourceDir, args.replace !== false);
          if ("conflict" in imported) return imported;
          saved = (await ctx.store.skillSync.attachDetectedLocalProvenance(imported.id, sourceDir)) ?? imported;
        } else {
          const id = String(args.id ?? "").trim();
          const description = String(args.description ?? "").trim();
          const instructions = String(args.instructions ?? "").trim();
          const name = typeof args.name === "string" && args.name.trim() ? args.name.trim() : undefined;
          if (!id || !description || !instructions) {
            throw new Error("技能标识（id）、简介（description）与正文（instructions）不能为空（或提供 sourceDir 导入完整技能目录）。");
          }
          const markdown = buildSkillMarkdown({ id, name, description, instructions });
          const imported = ctx.store.skills.import(markdown, args.replace !== false);
          if ("conflict" in imported) return imported;
          saved = imported;
          if (args.files && typeof args.files === "object" && !Array.isArray(args.files)) {
            for (const [relPath, fileContent] of Object.entries(args.files as Record<string, unknown>)) {
              if (typeof fileContent !== "string") continue;
              const isScript = relPath.startsWith("scripts/") || /\.(?:sh|bash|zsh|py)$/i.test(relPath);
              saved = ctx.store.skills.writePackageFile(saved.id, relPath, fileContent, isScript);
            }
          }
        }
        // Refresh managed read-only runtime skills for any active partner already binding this skill.
        for (const partner of ws.listAgents(false, grant.agent.orgId)) {
          if (!partner.skillIds.includes(saved.id)) continue;
          ctx.syncPartnerSkills(partner);
        }
        ctx.callbacks.onMatterChanged?.(grant.channelId);
        return {
          skill: {
            id: saved.id,
            name: saved.name,
            description: saved.description,
            enabled: saved.enabled,
            source: saved.source,
            fileCount: saved.fileCount,
            resourceSummary: saved.resourceSummary,
            files: saved.files.map((f) => f.relativePath),
          },
        };
      }

      case "mcp_server_upsert": {
        const name = String(args.name ?? "").trim();
        const transport = (args.transport === "streamable_http" || args.transport === "sse" ? args.transport : "stdio") as McpServerTransport;
        if (!name) throw new Error("MCP 服务名称不能为空。");
        const saved = ws.upsertMcpServer({
          ...(typeof args.id === "string" && args.id.trim() ? { id: args.id.trim() } : {}),
          name,
          transport,
          ...(typeof args.command === "string" ? { command: args.command } : {}),
          ...(Array.isArray(args.args) ? { args: args.args.map(String) } : {}),
          ...(typeof args.url === "string" ? { url: args.url } : {}),
          ...(args.env && typeof args.env === "object" && !Array.isArray(args.env)
            ? { env: args.env as Record<string, string> }
            : {}),
          ...(args.headers && typeof args.headers === "object" && !Array.isArray(args.headers)
            ? { headers: args.headers as Record<string, string> }
            : {}),
          ...(typeof args.enabled === "boolean" ? { enabled: args.enabled } : {}),
        });
        ctx.callbacks.onMatterChanged?.(grant.channelId);
        return {
          server: {
            id: saved.id,
            name: saved.name,
            transport: saved.transport,
            ...(saved.command ? { command: saved.command } : {}),
            args: saved.args,
            ...(saved.url ? { url: saved.url } : {}),
            envKeys: saved.envKeys,
            headerKeys: Object.keys(saved.headers ?? {}),
            enabled: saved.enabled,
          },
        };
      }

      case "mcp_server_delete": {
        const id = String(args.id ?? "").trim();
        if (!id) throw new Error("请提供 MCP 服务标识（id）。");
        const existing = ws.getMcpServer(id);
        const decision = await ctx.callbacks.requestApproval({
          channelId: grant.channelId,
          taskId: grant.taskId,
          runId: grant.runId,
          agentId: grant.agentId,
          actionKind: "extension_write",
          title: `允许「${grant.agent.name}」删除外部 MCP 服务「${existing.name}」？`,
          detail: {
            toolName: "mcp_server_delete",
            extensionId: existing.id,
            reason: `将删除共享外部 MCP 服务「${existing.name} (${existing.id})」并清理关联密钥`,
          },
        });
        if (decision !== "approved") {
          return { deleted: false, approved: false, message: "用户未批准删除该 MCP 服务。" };
        }
        const res = ctx.callbacks.onMcpServerDelete
          ? await ctx.callbacks.onMcpServerDelete(existing.id)
          : ws.deleteMcpServer(existing.id);
        ctx.callbacks.onMatterChanged?.(grant.channelId);
        return { deleted: res.deleted, approved: true, id: existing.id };
      }

    default:
      return UNHANDLED_MCP_TOOL;
  }
}

function resolveMcpPluginSource(
  grant: McpRunGrant,
  args: Record<string, unknown>,
): { source: KeylinePluginImportSource; displayPath?: string } {
  if (typeof args.directoryPath === "string" && args.directoryPath.trim()) {
    const resolvedDir = resolveGrantPath(grant, args.directoryPath);
    return { source: { directoryPath: resolvedDir }, displayPath: resolvedDir };
  }
  if (typeof args.archivePath === "string" && args.archivePath.trim()) {
    const resolvedFile = resolveGrantPath(grant, args.archivePath);
    return { source: { archivePath: resolvedFile }, displayPath: resolvedFile };
  }
  if (typeof args.archiveBase64 === "string" && args.archiveBase64.trim()) {
    return { source: { archiveBase64: args.archiveBase64.trim() } };
  }
  throw new Error("请提供 archivePath（.kplugin 文件路径）、directoryPath（本地插件目录）或 archiveBase64。");
}

function resolveMcpPackSource(
  grant: McpRunGrant,
  args: Record<string, unknown>,
): { source: { archivePath?: string; archiveBase64?: string; slug?: string }; displayPath?: string } {
  if (typeof args.archivePath === "string" && args.archivePath.trim()) {
    const resolvedFile = resolveGrantPath(grant, args.archivePath);
    return { source: { archivePath: resolvedFile }, displayPath: resolvedFile };
  }
  if (typeof args.archiveBase64 === "string" && args.archiveBase64.trim()) {
    return { source: { archiveBase64: args.archiveBase64.trim() } };
  }
  if (typeof args.slug === "string" && args.slug.trim()) {
    return { source: { slug: args.slug.trim() } };
  }
  throw new Error("请提供 archivePath（.kpack 文件路径）、archiveBase64 或云端模板 slug。");
}

function formatMcpPluginSummary(record: KeylinePluginRecord) {
  const c = record.manifest.contributes;
  return {
    slug: record.slug,
    name: record.manifest.name,
    version: record.manifest.version,
    category: record.manifest.category,
    tagline: record.manifest.tagline,
    enabled: record.enabled,
    running: record.running,
    riskLevel: record.manifest.riskLevel,
    permissions: record.manifest.runtime.permissions,
    checksumVerified: record.checksumVerified,
    packageDir: record.packageDir,
    dataDir: record.dataDir,
    contributionSummary: {
      connectors: c.connectors?.length ?? 0,
      workspaceHooks: c.workspaceHooks?.length ?? 0,
      workspaceDiff: c.workspaceDiff?.length ?? 0,
      projectSettings: c.projectSettings?.length ?? 0,
      statusBadges: c.statusBadges?.length ?? 0,
      workspacePanels: c.workspacePanels?.length ?? 0,
      contextActions: c.contextActions?.length ?? 0,
      executionBackends: c.executionBackends?.length ?? 0,
      agentTools: c.agentTools?.length ?? 0,
      microTools: c.microTools?.length ?? 0,
    },
    ...(record.sidecar ? {
      sidecar: {
        configured: record.sidecar.configured,
        installed: record.sidecar.installed,
        running: record.sidecar.running,
        ...(record.sidecar.command ? { command: record.sidecar.command } : {}),
        ...(record.sidecar.lastError ? { lastError: record.sidecar.lastError } : {}),
      },
    } : {}),
    ...(record.lastError ? { lastError: record.lastError } : {}),
  };
}

function formatMcpPluginPreview(preview: KeylinePluginImportPreview) {
  return {
    format: preview.format,
    slug: preview.slug,
    name: preview.name,
    version: preview.version,
    ...(preview.author ? { author: preview.author } : {}),
    category: preview.category,
    tagline: preview.tagline,
    runtimeMode: preview.runtimeMode,
    riskLevel: preview.riskLevel,
    ...(preview.riskNotice ? { riskNotice: preview.riskNotice } : {}),
    permissions: preview.permissions,
    elevatedPermissions: preview.elevatedPermissions,
    contributionSummary: preview.contributionSummary,
    supportsSidecar: preview.supportsSidecar,
    ...(preview.sidecarCommand ? { sidecarCommand: preview.sidecarCommand } : {}),
    fileCount: preview.fileCount,
    totalBytes: preview.totalBytes,
    hasChecksums: preview.hasChecksums,
    checksumVerified: preview.checksumVerified,
    isUpgrade: preview.isUpgrade,
    ...(preview.existingVersion ? { existingVersion: preview.existingVersion } : {}),
  };
}

function formatMcpPackPreview(preview: KpackInstallPreview) {
  return {
    slug: preview.manifest.slug,
    title: preview.manifest.title,
    kind: preview.manifest.kind,
    version: preview.manifest.version,
    summary: preview.manifest.summary,
    counts: preview.manifest.counts,
    securitySummary: preview.manifest.securitySummary,
    conflicts: preview.conflicts,
    checksumVerified: preview.checksumVerified,
    sizeBytes: preview.sizeBytes,
    ...(preview.isNativeKplugin ? { isNativeKplugin: true } : {}),
    plugins: Object.values(preview.pluginPreviews).map((p) => formatMcpPluginPreview(p)),
    tools: Object.values(preview.toolPreviews).map((t) => ({
      slug: t.slug,
      title: t.title,
      version: t.version,
      riskLevel: t.riskLevel,
      permissions: t.permissions,
      isUpgrade: t.isUpgrade,
      checksumVerified: t.checksumVerified,
    })),
    warnings: preview.warnings,
  };
}
