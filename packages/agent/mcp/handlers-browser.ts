import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants as fsConstants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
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
import type { BrowserFormSubmissionReview, ControlledBrowserManager } from "../browser/browser-manager.ts";
import { SNAPSHOT_MODES, type BrowserSnapshotOptions, type BrowserNavigateAction, type BrowserScrollDirection } from "../browser/types.ts";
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
  isGrantReadonly,
  McpToolDenial,
  requiresToolImportApproval,
  resolveGrantPath,
  resolveToolPackageSource,
  type McpRunGrant,
  type McpToolContext,
} from "./types.ts";
import { browserToolAccess } from "./browser-policy.ts";

// Reuse only the labels of the last indexed page. Taking a fresh snapshot for
// the approval card would reassign the very references we are about to use.
const lastPage = new WeakMap<McpRunGrant, { tabId: string; revision: number; labels: Map<string, string> }>();

function checkBrowserGrant(ctx: McpToolContext, grant: McpRunGrant, name: string, args: Record<string, unknown>) {
  ctx.assertActiveGrant(grant);
  if (isGrantReadonly(grant) && browserToolAccess(name, args) !== "read") {
    throw new McpToolDenial("policy_denied", "当前伙伴处于只读安全模式（readonly），不能执行此浏览器操作。");
  }
}

const MAX_BROWSER_UPLOAD_FILES = 10;
const MAX_BROWSER_UPLOAD_FILE_BYTES = 20 * 1024 * 1024;
const MAX_BROWSER_UPLOAD_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_BROWSER_UPLOAD_SUMMARY_BYTES = 16_384;

function sanitizeApprovalLineText(value: string): string {
  return value.replace(/[\r\n\u0000-\u001F\u007F\p{Cf}]+/gu, " ").trim();
}

function formatUploadByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

interface InspectedUploadFile {
  rawPath: string;
  canonicalPath: string;
  name: string;
  size: number;
  mtimeMs: number;
  sha256: string;
  buffer?: Buffer;
}

function inspectBrowserUploadFiles(
  grant: McpRunGrant,
  rawPaths: readonly string[],
  opts: { retainBuffers: boolean },
): InspectedUploadFile[] {
  const inspected: InspectedUploadFile[] = [];
  let totalBytes = 0;
  const openFlags = process.platform === "win32"
    ? fsConstants.O_RDONLY
    : (fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
  const chunkBuf = Buffer.allocUnsafe(64 * 1024);

  for (const rawPath of rawPaths) {
    const resolvedPath = resolveGrantPath(grant, rawPath);
    if (!resolvedPath || !existsSync(resolvedPath)) {
      throw new Error(`找不到待上传的本地文件：${rawPath}`);
    }
    const canonicalPath = realpathSync(resolvedPath);
    let fd: number | undefined;
    try {
      fd = openSync(canonicalPath, openFlags);
      const st = fstatSync(fd);
      if (!st.isFile()) {
        throw new Error(`目标路径不是普通文件，无法上传：${rawPath}`);
      }
      if (st.size > MAX_BROWSER_UPLOAD_FILE_BYTES) {
        throw new Error(`单个上传文件不能超过 20 MB：${basename(canonicalPath)}`);
      }
      const hash = createHash("sha256");
      const chunks: Buffer[] = [];
      let fileBytes = 0;
      for (;;) {
        const remaining = MAX_BROWSER_UPLOAD_FILE_BYTES - fileBytes;
        const toRead = Math.min(chunkBuf.length, remaining + 1);
        const bytesRead = readSync(fd, chunkBuf, 0, toRead, null);
        if (bytesRead <= 0) break;
        fileBytes += bytesRead;
        if (fileBytes > MAX_BROWSER_UPLOAD_FILE_BYTES) {
          throw new Error(`单个上传文件不能超过 20 MB：${basename(canonicalPath)}`);
        }
        totalBytes += bytesRead;
        if (totalBytes > MAX_BROWSER_UPLOAD_TOTAL_BYTES) {
          throw new Error("单次上传文件总大小不能超过 32 MB。");
        }
        const slice = chunkBuf.subarray(0, bytesRead);
        hash.update(slice);
        if (opts.retainBuffers) {
          chunks.push(Buffer.from(slice));
        }
      }
      const sha256 = hash.digest("hex");
      inspected.push({
        rawPath,
        canonicalPath,
        name: basename(canonicalPath),
        size: fileBytes,
        mtimeMs: Math.round(st.mtimeMs || Date.now()),
        sha256,
        ...(opts.retainBuffers ? { buffer: Buffer.concat(chunks, fileBytes) } : {}),
      });
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    }
  }
  return inspected;
}

// AI-driven file uploads always require explicit user approval (including in full_auto).
// Both exact files (canonical paths + content digests) and destination website (host state +
// live page URL/origin + form action origin) are rechecked before and inside the page script;
// if either changes before handing bytes to the page, fresh approval is requested.
async function approveAndUploadBrowserFiles(
  ctx: McpToolContext,
  grant: McpRunGrant,
  args: Record<string, unknown>,
  rawPaths: readonly string[],
  tabId: string | undefined,
  ref: string | undefined,
  selector: string | undefined,
) {
  const browser = ctx.callbacks.browser;
  if (!browser) throw new Error("当前运行时未启用内置浏览器能力。");
  if (!ctx.callbacks.requestApproval) throw new McpToolDenial("policy_denied", "当前运行时不支持浏览器操作审批。");

  const context = {
    runId: grant.runId,
    agentId: grant.agentId,
    taskId: grant.taskId,
    rootTaskId: grant.rootTaskId,
    channelId: grant.channelId,
    actor: "agent" as const,
  };
  const safeRef = typeof ref === "string" && /^e\d+$/.test(ref) ? ref : undefined;
  const MAX_REAPPROVALS = 2;
  let changeReason: string | undefined;
  let targetTabId = tabId;

  for (let attempt = 0; attempt <= MAX_REAPPROVALS; attempt++) {
    checkBrowserGrant(ctx, grant, "browser_upload_file", args);
    const destBefore = await browser.inspectUploadDestination({
      ...(targetTabId ? { tabId: targetTabId } : {}),
      ...(ref ? { ref } : {}),
      ...(selector ? { selector } : {}),
      context,
    });
    targetTabId = destBefore.tabId;
    const filesBefore = inspectBrowserUploadFiles(grant, rawPaths, { retainBuffers: false });
    const totalBytes = filesBefore.reduce((sum, f) => sum + f.size, 0);

    const page = lastPage.get(grant);
    const snapshotLabel = safeRef && page?.tabId === destBefore.tabId && page.revision === destBefore.revision
      ? page.labels.get(safeRef) : undefined;
    const rawElementLabel = destBefore.targetLabel || snapshotLabel;
    const safeElementLabel = rawElementLabel
      ? boundText(rawElementLabel.replace(/[\s\p{Cf}\p{Cc}]+/gu, " ").trim(), 120)
      : undefined;
    const safePageTitle = destBefore.pageTitle?.trim()
      ? boundText(destBefore.pageTitle.replace(/[\s\p{Cf}\p{Cc}]+/gu, " ").trim(), 120)
      : undefined;
    const labelText = safeElementLabel ? `「${safeElementLabel}」` : "文件上传控件";
    const destLabel = destBefore.destinationOrigin || destBefore.host || destBefore.safeDestinationUrl || "当前网页";
    const titlePrefix = attempt > 0 ? "上传目标已变化，请重新确认：" : "";

    const headerLines = [
      ...(changeReason ? [`注意：审批期间${changeReason}，需要重新确认后才会上传。`] : []),
      `目标网站：${destLabel}`,
      `当前页面：${destBefore.safeDestinationUrl}`,
      ...(destBefore.formActionOrigin ? [`表单提交目标：${destBefore.formActionOrigin}`] : []),
      `上传控件：${labelText}${safeRef ? ` (${safeRef})` : ""}`,
      `待上传本地文件（${filesBefore.length} 个，共 ${formatUploadByteSize(totalBytes)}）：`,
    ];
    const fileLines = filesBefore.map(
      (f, idx) => `${idx + 1}. ${sanitizeApprovalLineText(f.canonicalPath)}（${formatUploadByteSize(f.size)}，${f.size} 字节）`,
    );
    const fullSummary = [...headerLines, ...fileLines].join("\n");
    const summary = Buffer.byteLength(fullSummary) <= MAX_BROWSER_UPLOAD_SUMMARY_BYTES
      ? fullSummary
      : boundText(
          [
            ...headerLines,
            `完整文件清单（共 ${filesBefore.length} 个文件）见下方详情，请逐项核对全部绝对路径后再批准。`,
          ].join("\n"),
          MAX_BROWSER_UPLOAD_SUMMARY_BYTES,
        );

    const decision = await ctx.callbacks.requestApproval({
      channelId: grant.channelId,
      taskId: grant.taskId,
      runId: grant.runId,
      agentId: grant.agentId,
      actionKind: "external_send",
      title: boundText(`${titlePrefix}允许伙伴向 ${destLabel} 上传 ${filesBefore.length} 个本地文件？`, 320),
      summary,
      detail: {
        requestType: "browser_file_upload",
        toolName: "browser_upload_file",
        tabId: destBefore.tabId,
        networkHost: destBefore.host,
        destinationOrigin: destBefore.destinationOrigin,
        destinationUrl: destBefore.safeDestinationUrl,
        ...(destBefore.formActionOrigin ? { formActionOrigin: destBefore.formActionOrigin } : {}),
        ...(safePageTitle ? { pageTitle: safePageTitle } : {}),
        ...(safeElementLabel ? { elementLabel: safeElementLabel } : {}),
        fileNames: filesBefore.map((f) => f.name),
        filePaths: filesBefore.map((f) => f.canonicalPath),
        fileSizes: filesBefore.map((f) => f.size),
        fileDigests: filesBefore.map((f) => f.sha256),
        totalBytes,
        ...(safeRef ? { ref: safeRef } : {}),
        ...(changeReason ? { reapprovalReason: changeReason } : {}),
      },
      options: [
        { id: "accept", label: "批准并上传", tone: "primary" },
        { id: "reject", label: "取消上传", tone: "destructive" },
      ],
    });
    if (decision !== "approved") {
      throw new McpToolDenial("user_denied", "用户拒绝了此次文件上传操作。");
    }

    // Re-check grant, live destination website/page revision/form target, and exact files before granting page access
    checkBrowserGrant(ctx, grant, "browser_upload_file", args);
    const destAfter = await browser.inspectUploadDestination({
      tabId: destBefore.tabId,
      ...(ref ? { ref } : {}),
      ...(selector ? { selector } : {}),
      context,
    });
    const destChanged = destAfter.tabId !== destBefore.tabId
      || destAfter.destinationUrl !== destBefore.destinationUrl
      || destAfter.destinationOrigin !== destBefore.destinationOrigin
      || (destAfter.formActionOrigin ?? "") !== (destBefore.formActionOrigin ?? "")
      || destAfter.revision !== destBefore.revision;

    let filesAfter: InspectedUploadFile[] | undefined;
    let filesChanged = false;
    try {
      filesAfter = inspectBrowserUploadFiles(grant, rawPaths, { retainBuffers: true });
      filesChanged = filesAfter.length !== filesBefore.length || filesAfter.some((f, idx) => {
        const prev = filesBefore[idx]!;
        return f.canonicalPath !== prev.canonicalPath || f.size !== prev.size || f.sha256 !== prev.sha256;
      });
    } catch {
      filesChanged = true;
    }

    if (destChanged || filesChanged || !filesAfter) {
      changeReason = destChanged && filesChanged
        ? "目标网页与待上传文件均已变化"
        : destChanged
          ? "目标网页或页面状态已变化"
          : "待上传文件路径或内容已变化";
      continue;
    }

    const files = filesAfter.map((f) => ({
      name: f.name,
      mimeType: inferMimeType(f.name),
      base64: (f.buffer ?? Buffer.alloc(0)).toString("base64"),
      lastModified: f.mtimeMs,
    }));
    const uploadRes = await browser.uploadFiles({
      ref,
      selector,
      ...verificationArgs(args),
      tabId: destAfter.tabId,
      expectedUrl: destAfter.destinationUrl,
      expectedOrigin: destAfter.destinationOrigin,
      ...(destAfter.formActionOrigin ? { expectedFormActionOrigin: destAfter.formActionOrigin } : {}),
      expectedRevision: destAfter.revision,
      files,
      context,
    });
    if (uploadRes.destinationMismatch) {
      changeReason = "目标网页或表单提交目标已变化";
      continue;
    }
    return uploadRes;
  }

  throw new Error("审批期间目标网页或待上传文件持续变化，已取消上传。");
}

// Enforce one approval at the host, even for engines that pre-approve MCP calls
// or never send a permission callback. Do not persist typed text in the card.
async function approveBrowserInput(
  ctx: McpToolContext,
  grant: McpRunGrant,
  name: "browser_click" | "browser_type",
  args: Record<string, unknown>,
  tabId?: string,
) {
  const liveTaskSafety = grant.taskId
    ? (ctx.store.background.findTask(grant.taskId)?.executionSafetyMode
      ?? (grant.rootTaskId && grant.rootTaskId !== grant.taskId
        ? ctx.store.background.findTask(grant.rootTaskId)?.executionSafetyMode
        : undefined))
    : undefined;
  const mode = isGrantReadonly(grant)
    ? "readonly"
    : (liveTaskSafety ?? grant.agent.executionSafetyMode);
  if (mode === "full_auto") return { tabId };
  const browser = ctx.callbacks.browser;
  if (!browser) throw new Error("当前运行时未启用内置浏览器能力。");
  const context = {
    runId: grant.runId, agentId: grant.agentId, taskId: grant.taskId,
    rootTaskId: grant.rootTaskId, channelId: grant.channelId, actor: "agent" as const,
  };
  const tabs = browser.listTabs(context);
  const target = tabs.find(tab => tabId ? tab.tabId === tabId : tab.isActive);
  if (!target) throw new Error("页签不存在或无权操作，请通过 browser_tabs 确认当前任务可操作的页签。");
  if (!ctx.callbacks.requestApproval) throw new McpToolDenial("policy_denied", "当前运行时不支持浏览器操作审批。");
  const expectedRevision = browser.actionRevision(target.tabId);
  const parsedUrl = URL.canParse(target.url) ? new URL(target.url) : undefined;
  const host = parsedUrl ? parsedUrl.host : "";
  const safePageUrl = parsedUrl ? `${parsedUrl.origin}${parsedUrl.pathname}` : undefined;
  const ref = typeof args.ref === "string" && /^e\d+$/.test(args.ref) ? args.ref : undefined;
  const page = lastPage.get(grant);
  const label = ref && page?.tabId === target.tabId && page.revision === expectedRevision
    ? page.labels.get(ref) : undefined;
  const safeElementLabel = label && !(typeof args.text === "string" && args.text && label.includes(args.text))
    ? boundText(label.replace(/[\s\p{Cf}\p{Cc}]+/gu, " ").trim(), 120)
    : undefined;
  const labelText = safeElementLabel ? `「${safeElementLabel}」` : "";
  const safePageTitle = target.title?.trim()
    ? boundText(target.title.replace(/[\s\p{Cf}\p{Cc}]+/gu, " ").trim(), 120)
    : undefined;
  const action = name === "browser_click" ? `点击${labelText || "网页元素"}`
    : `向${labelText || "网页输入框"}输入内容${args.submit === true ? "并提交" : ""}`;
  const decision = await ctx.callbacks.requestApproval({
    channelId: grant.channelId, taskId: grant.taskId, runId: grant.runId, agentId: grant.agentId,
    actionKind: "external_send",
    title: `允许伙伴在 ${host || "当前网页"} ${action}？`,
    summary: `此次操作${ref ? `将作用于元素 ${ref}，` : ""}可能向网站发送数据或更改网页内容。`,
    detail: {
      toolName: name,
      tabId: target.tabId,
      networkHost: host,
      ref,
      submit: args.submit === true,
      ...(safeElementLabel ? { elementLabel: safeElementLabel } : {}),
      ...(safePageTitle ? { pageTitle: safePageTitle } : {}),
      ...(safePageUrl ? { pageUrl: safePageUrl } : {}),
    },
  });
  if (decision !== "approved") throw new McpToolDenial("user_denied", "用户拒绝了此次浏览器操作。");
  return { tabId: target.tabId, expectedUrl: target.url, expectedRevision };
}

async function approveBrowserForm(
  ctx: McpToolContext,
  grant: McpRunGrant,
  name: "browser_click" | "browser_type",
  review: BrowserFormSubmissionReview,
) {
  if (!ctx.callbacks.requestApproval) throw new McpToolDenial("policy_denied", "当前运行时不支持浏览器操作审批。");
  const cardLabel = (value: string, fallback: string) =>
    boundText(value.replace(/[\s\p{Cf}\p{Cc}]+/gu, " ").trim(), 120) || fallback;
  const pageHost = new URL(review.sourceUrl).host;
  const destinationHost = new URL(review.actionUrl).host;
  const pageTitle = cardLabel(review.pageTitle ?? "", pageHost);
  const actionLabel = cardLabel(review.actionLabel, "提交");
  const fields = review.fields.map(({ label, length, clear }, index) => {
    const fieldLabel = cardLabel(label, `字段 ${index + 1}`);
    if (!length && clear) return `清空「${fieldLabel}」`;
    if (!clear) return `向「${fieldLabel}」追加内容`;
    return `填写「${fieldLabel}」`;
  });
  const decision = await ctx.callbacks.requestApproval({
    channelId: grant.channelId, taskId: grant.taskId, runId: grant.runId, agentId: grant.agentId,
    actionKind: "external_send",
    title: boundText(`确认在 ${pageHost} 点击「${actionLabel}」`, 320),
    summary: boundText([
      `批准后，将在「${pageTitle}」填写已暂存的 ${fields.length} 个字段，再点击「${actionLabel}」向 ${destinationHost} 提交。`,
      `将${fields.join("、")}。`,
    ].join("\n"), 4_096),
    detail: {
      requestType: "browser_form_submit",
      toolName: name,
      tabId: review.tabId,
      networkHost: destinationHost,
      submit: true,
      fieldCount: fields.length,
    },
    options: [
      { id: "accept", label: "批准并提交", tone: "primary" },
      { id: "reject", label: "取消提交", tone: "destructive" },
    ],
  });
  if (decision !== "approved") throw new McpToolDenial("user_denied", "用户拒绝了此次浏览器表单提交。");
  return decision;
}

function snapshotArgs(args: Record<string, unknown>): BrowserSnapshotOptions {
  const opts: BrowserSnapshotOptions = {};
  if (args.mode !== undefined) {
    const match = SNAPSHOT_MODES.find(mode => mode === args.mode);
    if (!match) throw new Error("未知的页面读取模式，请使用 " + SNAPSHOT_MODES.join("、"));
    opts.mode = match;
  }
  if (args.selector !== undefined) {
    if (typeof args.selector !== "string" || !args.selector.trim() || args.selector.length > 512) {
      throw new Error("请选择唯一可见的页面区域（CSS selector 不超过 512 字符）。");
    }
    opts.selector = args.selector.trim();
  }
  for (const name of ["offset", "maxElements", "maxTextChars"] as const) {
    const value = args[name];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < (name === "offset" ? 0 : 1)) {
      throw new Error("无效的页面读取参数 " + name);
    }
    opts[name] = value;
  }
  return opts;
}

function verificationArgs(args: Record<string, unknown>) {
  if (args.verifyText === undefined) return {};
  if (typeof args.verifyText !== "string" || !args.verifyText.trim() || args.verifyText.length > 160) {
    throw new Error("请提供操作后预期出现的可见文本（verifyText 不超过 160 字符）。");
  }
  return { verifyText: args.verifyText.trim() };
}

function isolatedBrowserSidebarLink(
  browser: NonNullable<McpToolContext["callbacks"]["browser"]>,
  tabId: string,
  explicitProfileId?: string,
): { sidebarLink: string } | Record<string, never> {
  const profileId = explicitProfileId?.trim()
    || browser.getStatus().tabs.find((tab) => tab.tabId === tabId)?.profileId?.trim();
  if (profileId && profileId !== "default") {
    return { sidebarLink: "keyline://browser/tab/" + tabId };
  }
  return {};
}

export async function handleBrowserMcpTool(
  ctx: McpToolContext,
  grant: McpRunGrant,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  if (!browserToolAccess(name, args)) return UNHANDLED_MCP_TOOL;
  checkBrowserGrant(ctx, grant, name, args);
  switch (name) {
      case "browser_open": {
        if (!ctx.callbacks.browser) throw new Error("当前运行时未启用内置浏览器能力。");
        const url = String(args.url ?? "").trim();
        if (!url) throw new Error("请提供要打开的网页地址（url）。");
        const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;
        const profileId = typeof args.profileId === "string" && args.profileId.trim() ? args.profileId.trim() : undefined;
        if (args.previewOnly !== undefined && typeof args.previewOnly !== "boolean") throw new Error("previewOnly 必须是布尔值。");
        if (args.receiptId !== undefined || args.linkId !== undefined || args.previewOnly === true) {
          if (!ctx.callbacks.openCapabilityPage || typeof args.receiptId !== "string" ||
              (args.linkId !== undefined && typeof args.linkId !== "string") ||
              tabId || profileId || args.reveal !== true) throw new Error("请使用原回执和 reveal:true 展示网页");
          const opened = await ctx.callbacks.openCapabilityPage(grant, args.receiptId, args.linkId, url, args.previewOnly === true);
          return { ...opened, ...isolatedBrowserSidebarLink(ctx.callbacks.browser, opened.tabId) };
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
        return args.reveal === true
          ? { ...opened, ...isolatedBrowserSidebarLink(ctx.callbacks.browser, opened.tabId, profileId) }
          : opened;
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
        return args.reveal === true
          ? { ...switched, ...isolatedBrowserSidebarLink(ctx.callbacks.browser, tabId) }
          : switched;
      }

      case "browser_snapshot": {
        if (!ctx.callbacks.browser) throw new Error("当前运行时未启用内置浏览器能力。");
        const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;
        const snapshot = await ctx.callbacks.browser.snapshot({
          ...(tabId ? { tabId } : {}),
          ...snapshotArgs(args),
          context: {
            runId: grant.runId,
            agentId: grant.agentId,
            taskId: grant.taskId,
            rootTaskId: grant.rootTaskId,
            channelId: grant.channelId,
            actor: "agent",
          },
        });
        checkBrowserGrant(ctx, grant, name, args);
        if (!snapshot.tabId.startsWith("bref_")) {
          const labels = new Map<string, string>();
          for (const el of snapshot.elements) {
            if (!el.label || el.label === el.value || /[?#]|:\/\//.test(el.label)) continue;
            if (!["button", "a", "input", "select"].includes(el.tag)) continue;
            labels.set(el.ref, boundText(el.label.replace(/[\s\p{Cf}]+/gu, " ").trim(), 50));
          }
          lastPage.set(grant, {
            tabId: snapshot.tabId, revision: ctx.callbacks.browser.actionRevision(snapshot.tabId), labels,
          });
        }
        return snapshot;
      }

      case "browser_click": {
        const browser = ctx.callbacks.browser;
        if (!browser) throw new Error("当前运行时未启用内置浏览器能力。");
        const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;
        const ref = typeof args.ref === "string" && args.ref.trim() ? args.ref.trim() : undefined;
        const selector = typeof args.selector === "string" && args.selector.trim() ? args.selector.trim() : undefined;
        if (!ref && !selector) throw new Error("请提供要点击元素的 ref（如 'e12'）或 selector。");
        const target = {
          tabId, ref, selector, ...verificationArgs(args),
          context: {
            runId: grant.runId, agentId: grant.agentId, taskId: grant.taskId,
            rootTaskId: grant.rootTaskId, channelId: grant.channelId, actor: "agent" as const,
          },
        };
        if ((grant.executionSafetyMode ?? grant.agent.executionSafetyMode) !== "full_auto") {
          const checkedTarget = { ...target, owner: grant, checkAccess: () => checkBrowserGrant(ctx, grant, name, args) };
          const navigation = await browser.tryReadNavigation(checkedTarget);
          if (navigation) return navigation;
          const submission = await browser.trySubmitFormDraft(checkedTarget,
            review => approveBrowserForm(ctx, grant, name, review));
          if (submission) return submission;
        }
        const approved = await approveBrowserInput(ctx, grant, name, args, tabId);
        checkBrowserGrant(ctx, grant, name, args);
        return browser.click({ ...target, ...approved });
      }

      case "browser_type": {
        const browser = ctx.callbacks.browser;
        if (!browser) throw new Error("当前运行时未启用内置浏览器能力。");
        const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;
        const ref = typeof args.ref === "string" && args.ref.trim() ? args.ref.trim() : undefined;
        const selector = typeof args.selector === "string" && args.selector.trim() ? args.selector.trim() : undefined;
        if (!ref && !selector) throw new Error("请提供目标输入框的 ref 或 selector。");
        const text = typeof args.text === "string" ? args.text : "";
        const clear = args.clear !== false;
        const target = {
          tabId, ref, selector, ...verificationArgs(args),
          context: {
            runId: grant.runId, agentId: grant.agentId, taskId: grant.taskId,
            rootTaskId: grant.rootTaskId, channelId: grant.channelId, actor: "agent" as const,
          },
        };
        if ((grant.executionSafetyMode ?? grant.agent.executionSafetyMode) !== "full_auto") {
          const checkedTarget = { ...target, owner: grant, checkAccess: () => checkBrowserGrant(ctx, grant, name, args) };
          if (args.submit === true) {
            const navigation = await browser.tryReadNavigation({ ...checkedTarget, query: { text, append: !clear } });
            if (navigation) return navigation;
            const submission = await browser.trySubmitFormDraft({
              ...checkedTarget, finalInput: { text, clear },
            }, review => approveBrowserForm(ctx, grant, name, review));
            if (submission) return submission;
          } else {
            const staged = await browser.tryStageFormInput({ ...checkedTarget, text, clear });
            if (staged) return staged;
          }
        }
        const approved = await approveBrowserInput(ctx, grant, name, args, tabId);
        checkBrowserGrant(ctx, grant, name, args);
        return browser.type({
          ...target,
          ...approved,
          text,
          ...(typeof args.clear === "boolean" ? { clear: args.clear } : {}),
          ...(typeof args.submit === "boolean" ? { submit: args.submit } : {}),
        });
      }

      case "browser_upload_file": {
        const browser = ctx.callbacks.browser;
        if (!browser) throw new Error("当前运行时未启用内置浏览器能力。");
        checkBrowserGrant(ctx, grant, name, args);
        const tabId = typeof args.tabId === "string" && args.tabId.trim() ? args.tabId.trim() : undefined;
        const ref = typeof args.ref === "string" && args.ref.trim() ? args.ref.trim() : undefined;
        const selector = typeof args.selector === "string" && args.selector.trim() ? args.selector.trim() : undefined;
        if (!ref && !selector) {
          throw new Error('请提供目标文件上传控件的 ref 或 selector（例如 \'input[type="file"]\'）。');
        }
        const rawPaths: string[] = [];
        if (Array.isArray(args.paths)) {
          for (const entry of args.paths) {
            if (typeof entry === "string" && entry.trim()) rawPaths.push(entry.trim());
          }
        }
        if (typeof args.path === "string" && args.path.trim()) {
          rawPaths.push(args.path.trim());
        }
        if (rawPaths.length === 0) {
          throw new Error("请提供至少一个待上传的本地文件路径（paths 或 path）。");
        }
        if (rawPaths.length > MAX_BROWSER_UPLOAD_FILES) {
          throw new Error(`单次最多上传 ${MAX_BROWSER_UPLOAD_FILES} 个文件。`);
        }
        return approveAndUploadBrowserFiles(ctx, grant, args, rawPaths, tabId, ref, selector);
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
        checkBrowserGrant(ctx, grant, name, args);
        const saveAsArtifact = !isGrantReadonly(grant) && args.saveAsArtifact !== false;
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
