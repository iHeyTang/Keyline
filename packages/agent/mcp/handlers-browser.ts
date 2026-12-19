import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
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
import { runBuiltinToolHeadless } from "../builtin-tools.ts";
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

export async function handleBrowserMcpTool(
  ctx: McpToolContext,
  grant: McpRunGrant,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const ws = ctx.store.workspace;
  switch (name) {
      case "browser_open": {
        if (!ctx.callbacks.browser) throw new Error("当前运行时未启用内置浏览器能力。");
        const url = String(args.url ?? "").trim();
        if (!url) throw new Error("请提供要打开的网页地址（url）。");
        const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;
        const profileId = typeof args.profileId === "string" && args.profileId.trim() ? args.profileId.trim() : undefined;
        if (args.receiptId !== undefined || args.linkId !== undefined) {
          if (!ctx.callbacks.openCapabilityPage || typeof args.receiptId !== "string" ||
              (args.linkId !== undefined && typeof args.linkId !== "string") ||
              tabId || profileId || args.reveal !== true) throw new Error("请使用原回执和 reveal:true 展示网页");
          const opened = await ctx.callbacks.openCapabilityPage(grant,args.receiptId,args.linkId,url);
          return {...opened,sidebarLink:"keyline://browser/tab/"+opened.tabId};
        }
        if (profileId && /^[^a-z0-9-]*kl-site-/i.test(profileId)) throw new Error("请通过插件回执打开此账号网页");
        const opened = await ctx.callbacks.browser.open({
          url,
          ...(tabId ? { tabId } : {}),
          ...(profileId ? { profileId } : {}),
          ...(args.newTab === true ? { newTab: true } : {}),
          reveal: args.reveal === true,
          context: {
            runId: grant.runId,
            agentId: grant.agentId,
            taskId: grant.taskId,
            rootTaskId: grant.rootTaskId,
            channelId: grant.channelId,
            actor: "agent",
          },
        });
        return args.reveal === true ? { ...opened, sidebarLink: "keyline://browser/tab/" + opened.tabId } : opened;
      }

      case "browser_list_tabs": {
        if (!ctx.callbacks.browser) throw new Error("当前运行时未启用内置浏览器能力。");
        return {
          tabs: ctx.callbacks.browser.listTabs({
            runId: grant.runId,
            agentId: grant.agentId,
            taskId: grant.taskId,
            rootTaskId: grant.rootTaskId,
            channelId: grant.channelId,
            actor: "agent",
          }),
        };
      }

      case "browser_switch_tab": {
        if (!ctx.callbacks.browser) throw new Error("当前运行时未启用内置浏览器能力。");
        const tabId = String(args.tabId ?? "").trim();
        if (!tabId) throw new Error("请提供要切换的页签 ID（tabId）。");
        const switched = await ctx.callbacks.browser.switchTab({
          tabId,
          reveal: args.reveal === true,
          context: {
            runId: grant.runId,
            agentId: grant.agentId,
            taskId: grant.taskId,
            rootTaskId: grant.rootTaskId,
            channelId: grant.channelId,
            actor: "agent",
          },
        });
        return args.reveal === true ? { ...switched, sidebarLink: "keyline://browser/tab/" + tabId } : switched;
      }

      case "browser_snapshot": {
        if (!ctx.callbacks.browser) throw new Error("当前运行时未启用内置浏览器能力。");
        const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;
        const maxElements = typeof args.maxElements === "number" ? args.maxElements : undefined;
        return ctx.callbacks.browser.snapshot({
          ...(tabId ? { tabId } : {}),
          ...(maxElements !== undefined ? { maxElements } : {}),
          context: {
            runId: grant.runId,
            agentId: grant.agentId,
            taskId: grant.taskId,
            rootTaskId: grant.rootTaskId,
            channelId: grant.channelId,
            actor: "agent",
          },
        });
      }

      case "browser_click": {
        if (!ctx.callbacks.browser) throw new Error("当前运行时未启用内置浏览器能力。");
        const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;
        const ref = typeof args.ref === "string" && args.ref.trim() ? args.ref.trim() : undefined;
        const selector = typeof args.selector === "string" && args.selector.trim() ? args.selector.trim() : undefined;
        if (!ref && !selector) throw new Error("请提供要点击元素的 ref（如 'e12'）或 selector。");
        return ctx.callbacks.browser.click({
          ...(tabId ? { tabId } : {}),
          ...(ref ? { ref } : {}),
          ...(selector ? { selector } : {}),
          context: {
            runId: grant.runId,
            agentId: grant.agentId,
            taskId: grant.taskId,
            rootTaskId: grant.rootTaskId,
            channelId: grant.channelId,
            actor: "agent",
          },
        });
      }

      case "browser_type": {
        if (!ctx.callbacks.browser) throw new Error("当前运行时未启用内置浏览器能力。");
        const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;
        const ref = typeof args.ref === "string" && args.ref.trim() ? args.ref.trim() : undefined;
        const selector = typeof args.selector === "string" && args.selector.trim() ? args.selector.trim() : undefined;
        if (!ref && !selector) throw new Error("请提供目标输入框的 ref 或 selector。");
        const text = typeof args.text === "string" ? args.text : "";
        return ctx.callbacks.browser.type({
          ...(tabId ? { tabId } : {}),
          ...(ref ? { ref } : {}),
          ...(selector ? { selector } : {}),
          text,
          ...(typeof args.clear === "boolean" ? { clear: args.clear } : {}),
          ...(typeof args.submit === "boolean" ? { submit: args.submit } : {}),
          context: {
            runId: grant.runId,
            agentId: grant.agentId,
            taskId: grant.taskId,
            rootTaskId: grant.rootTaskId,
            channelId: grant.channelId,
            actor: "agent",
          },
        });
      }

      case "browser_scroll": {
        if (!ctx.callbacks.browser) throw new Error("当前运行时未启用内置浏览器能力。");
        const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;
        const rawDir = String(args.direction ?? "down");
        const direction: BrowserScrollDirection = rawDir === "up" || rawDir === "top" || rawDir === "bottom" ? rawDir : "down";
        const amountPx = typeof args.amountPx === "number" ? args.amountPx : undefined;
        return ctx.callbacks.browser.scroll({
          ...(tabId ? { tabId } : {}),
          direction,
          ...(amountPx !== undefined ? { amountPx } : {}),
          context: {
            runId: grant.runId,
            agentId: grant.agentId,
            taskId: grant.taskId,
            rootTaskId: grant.rootTaskId,
            channelId: grant.channelId,
            actor: "agent",
          },
        });
      }

      case "browser_navigate": {
        if (!ctx.callbacks.browser) throw new Error("当前运行时未启用内置浏览器能力。");
        const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;
        const rawAction = String(args.action ?? "reload");
        const action: BrowserNavigateAction = rawAction === "url" || rawAction === "back" || rawAction === "forward" ? rawAction : "reload";
        const url = typeof args.url === "string" && args.url.trim() ? args.url.trim() : undefined;
        return ctx.callbacks.browser.navigate({
          ...(tabId ? { tabId } : {}),
          action,
          ...(url ? { url } : {}),
          context: {
            runId: grant.runId,
            agentId: grant.agentId,
            taskId: grant.taskId,
            rootTaskId: grant.rootTaskId,
            channelId: grant.channelId,
            actor: "agent",
          },
        });
      }

      case "browser_diagnostics": {
        if (!ctx.callbacks.browser) throw new Error("当前运行时未启用内置浏览器能力。");
        const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;
        return ctx.callbacks.browser.getDiagnostics({
          ...(tabId ? { tabId } : {}),
          includeWarnings: args.includeWarnings === true,
          limit: typeof args.limit === "number" ? args.limit : 30,
          context: {
            runId: grant.runId,
            agentId: grant.agentId,
            taskId: grant.taskId,
            rootTaskId: grant.rootTaskId,
            channelId: grant.channelId,
            actor: "agent",
          },
        });
      }

      case "browser_screenshot": {
        if (!ctx.callbacks.browser) throw new Error("当前运行时未启用内置浏览器能力。");
        const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;
        const shot = await ctx.callbacks.browser.screenshot({
          ...(tabId ? { tabId } : {}),
          context: {
            runId: grant.runId,
            agentId: grant.agentId,
            taskId: grant.taskId,
            rootTaskId: grant.rootTaskId,
            channelId: grant.channelId,
            actor: "agent",
          },
        });
        const saveAsArtifact = args.saveAsArtifact !== false;
        if (saveAsArtifact) {
          const rawName = typeof args.name === "string" && args.name.trim()
            ? args.name.trim()
            : `browser-screenshot-${Date.now()}.png`;
          const safeName = rawName.toLowerCase().endsWith(".png") ? rawName : `${rawName}.png`;
          const bytes = Buffer.from(shot.base64, "base64");
          const artifact = ctx.store.putArtifact(grant.runId, safeName, "image/png", bytes);
          ctx.callbacks.onMatterChanged?.(grant.channelId);
          return {
            tabId: shot.tabId,
            mimeType: shot.mimeType,
            bytes: bytes.length,
            artifact,
            previewLink: `keyline://artifact/${artifact.id}`,
          };
        }
        return {
          tabId: shot.tabId,
          mimeType: shot.mimeType,
          base64: shot.base64,
        };
      }

      case "browser_request_takeover": {
        if (!ctx.callbacks.browser) throw new Error("当前运行时未启用内置浏览器能力。");
        const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;
        const rawReason = String(args.reason ?? "manual_step");
        const reason: BrowserTakeoverReason =
          rawReason === "login" || rawReason === "captcha" || rawReason === "payment" || rawReason === "confirm_submit"
            ? rawReason
            : "manual_step";
        const summary = String(args.summary ?? "").trim();
        if (!summary) throw new Error("请提供清晰的接管说明（summary），方便用户知道需要在网页中完成什么操作。");
        return ctx.callbacks.browser.requestHumanTakeover({
          ...(tabId ? { tabId } : {}),
          reason,
          summary,
          channelId: grant.channelId,
          ...(grant.taskId ? { taskId: grant.taskId } : {}),
          ...(grant.rootTaskId ? { rootTaskId: grant.rootTaskId } : {}),
          runId: grant.runId,
          agentId: grant.agentId,
          signal: ctx.callbacks.getRunAbortSignal?.(grant.runId),
        });
      }

      case "browser_close": {
        if (!ctx.callbacks.browser) throw new Error("当前运行时未启用内置浏览器能力。");
        const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;
        return ctx.callbacks.browser.closeTab({
          ...(tabId ? { tabId } : {}),
          context: {
            runId: grant.runId,
            agentId: grant.agentId,
            taskId: grant.taskId,
            rootTaskId: grant.rootTaskId,
            channelId: grant.channelId,
            actor: "agent",
          },
        });
      }

    default:
      return UNHANDLED_MCP_TOOL;
  }
}
