import { MAX_TOOL_FILES, MAX_TOOL_INPUT_BYTES, type MaterialInput } from "../../packages/agent/material-input.ts";
import type { MatterSummary, ToolRegistryRecord } from "../../packages/agent/protocol.ts";
import type { InstallKpackResult, KpackInstallPreview } from "../../packages/agent/template-pack.ts";
import type { WorkspaceBundle } from "../panels/workspace-window-helpers.tsx";
import { materialLimitError } from "./tool-materials.ts";
import { toolReturnRoute, validToolReturn } from "./tool-return.ts";
import { tr } from "./i18n.ts";

/** Only the local workspace window receives this envelope. Never spread it into marketplace requests. */
export interface InstallContinuation {
  origin?: "launcher" | "context";
  projectId?: string;
  slug?: string;
  expectedTemplateId?: string;
  spaceId?: string;
  localKitId?: string;
  archiveBase64?: string;
  filename?: string;
  question: string;
  materials: { name: string; mime: string; text?: string; base64?: string; selectedText?: boolean }[];
  returnOrgId: string;
  returnScope?: string;
}

export type ContinuationChoice = {
  kind: "tool" | "partner";
  key: string;
  name: string;
  error?: string;
};

export type ContinuationDestination = {
  kind: "tool" | "partner";
  id: string;
  slug: string;
  version?: string;
  permissions?: readonly string[];
};

type SourceWorkspace = Pick<WorkspaceBundle, "activeOrgId" | "channels" | "matters">;

/** Workspace bundles contain only the most recent tasks. Resolve an older
 * destination by exact ID, never by title, and only in its original organization. */
export async function includeReturnTask(
  request: Pick<InstallContinuation, "returnScope" | "returnOrgId">,
  workspace: SourceWorkspace,
  read: (taskId: string) => Promise<MatterSummary | undefined>,
): Promise<SourceWorkspace> {
  const taskId = toolReturnRoute(request.returnScope, request.returnOrgId)?.taskId;
  if (!taskId || !request.returnOrgId || request.returnOrgId !== workspace.activeOrgId
      || workspace.matters?.some(m => m.task.id === taskId)) return workspace;
  const matter = await read(taskId).catch(() => undefined);
  if (!matter || matter.task.id !== taskId || matter.task.orgId !== request.returnOrgId) return workspace;
  return { ...workspace, matters: [...(workspace.matters ?? []), matter] };
}

export function checkContinuationSource(request: InstallContinuation, workspace: SourceWorkspace) {
  if (!request.returnOrgId || request.returnOrgId !== workspace.activeOrgId) {
    throw new Error(tr("工作区已变化，请切回原工作区后重试。", "Switch back to the original workspace and try again."));
  }
  if (request.returnScope) {
    const route = toolReturnRoute(request.returnScope, request.returnOrgId);
    if (!route || !validToolReturn(route, workspace)) {
      throw new Error(tr("找不到原任务或对话，请返回原草稿重试。", "Original task or chat unavailable. Retry from your draft."));
    }
  }
}

export function checkInstallRequest(request: InstallContinuation, workspace: SourceWorkspace) {
  checkContinuationSource(request, workspace);
  if ([request.localKitId, request.archiveBase64, request.slug].filter(Boolean).length !== 1
      || (request.slug && !request.expectedTemplateId)
      || (request.spaceId && !request.slug)
      || typeof request.question !== "string" || !Array.isArray(request.materials)
      || request.materials.length > MAX_TOOL_FILES || (!request.question.trim() && !request.materials.length)) {
    throw new Error(tr("安装请求无效，请从原草稿重新选择。", "Invalid install request. Choose again from your draft."));
  }
  let bytes = 0;
  for (const item of request.materials) {
    if (!item.name || /[\\/]/.test(item.name) || typeof item.mime !== "string"
      || (typeof item.text === "string") === (typeof item.base64 === "string")
      || (item.selectedText && typeof item.text !== "string")) {
      throw new Error(tr("材料已失效，请从原草稿重新选择。", "Material is unavailable. Choose it again from your draft."));
    }
    bytes += item.text !== undefined ? new TextEncoder().encode(item.text).length : atob(item.base64!).length;
    if (bytes > MAX_TOOL_INPUT_BYTES) throw new Error(tr("材料超过 12 MiB，请减少材料。", "Select fewer than 12 MiB of materials."));
  }
}

function materialError(request: InstallContinuation, input?: MaterialInput) {
  if (!request.materials.length) return "";
  if (!input) return tr("此工具不接收材料。", "This tool cannot accept materials.");
  return materialLimitError(input, request.materials.map((m, i) => ({
    id: String(i), name: m.name, ...(m.selectedText ? { selectedText: m.text } : {}),
  })));
}

export function continuationChoices(request: InstallContinuation, preview: KpackInstallPreview): ContinuationChoice[] {
  const { tools = [], partners = [] } = preview.manifest.contents;
  return [
    ...tools.flatMap(({ slug }) => {
      const spec = preview.toolPreviews[slug];
      if (!spec || spec.slug !== slug || spec.ui !== "a2ui") return [];
      return [{ kind: "tool" as const, key: slug, name: spec.title, error: materialError(request, spec.materialInput) }];
    }),
    ...partners.map(({ localKey, name }) => ({
      kind: "partner" as const, key: localKey, name,
      error: request.materials.length > 6 ? tr("伙伴最多接收 6 个附件。", "A Partner can receive up to 6 attachments.") : "",
    })),
  ];
}

export function defaultContinuationChoice(choices: ContinuationChoice[], preview: KpackInstallPreview) {
  const { start } = preview.manifest;
  // Do not silently reroute sensitive files to a Partner when a tool cannot accept them.
  const preferred = choices.find(item => item.kind === start?.kind && item.key === start.key);
  if (preferred) return preferred;
  const tools = choices.filter(item => item.kind === "tool" && !item.error);
  if (tools.length === 1) return tools[0];
  if (!preview.manifest.contents.tools?.length && choices.length === 1) return choices[0];
}

export function installedDestination(
  choice: ContinuationChoice, preview: KpackInstallPreview, receipt: InstallKpackResult,
): ContinuationDestination {
  const { start } = preview.manifest;
  const startId = start?.kind === choice.kind && start.key === choice.key && receipt.start?.kind === choice.kind
    ? receipt.start.key : undefined;
  const created = choice.kind === "tool" ? receipt.created.tools : receipt.created.partners;
  const matches = created.filter(item => startId ? item.id === startId && (!item.packageKey || item.packageKey === choice.key)
    : (item.packageKey ?? item.slug) === choice.key);
  if (matches.length !== 1) {
    throw new Error(tr("所选入口未能安装，原草稿已保留。请查看下方安装详情。", "The selected item wasn't installed. Your draft is kept. Check the installation details below."));
  }
  const { id, slug } = matches[0];
  const spec = choice.kind === "tool" ? preview.toolPreviews[choice.key] : undefined;
  return { kind: choice.kind, id, slug, ...(spec ? { version: spec.version, permissions: spec.permissions } : {}) };
}

export function toolContinuationLaunch(
  request: InstallContinuation, destination: ContinuationDestination, tools: readonly ToolRegistryRecord[],
) {
  const tool = tools.find(t => t.id === destination.id && t.slug === destination.slug);
  if (destination.kind !== "tool" || !tool?.enabled || !tool.hasCustomView || (tool.uiKind && tool.uiKind !== "a2ui")
      || (destination.version && tool.version !== destination.version)
      || (destination.permissions && tool.permissions.some(permission => !destination.permissions?.includes(permission)))) {
    throw new Error(tr("工具已变更、停用或移除，请检查后重试。", "The tool changed, was disabled or removed. Review it and try again."));
  }
  const error = materialError(request, tool.materialInput);
  if (error) throw new Error(error);
  const keylineMaterials = request.materials.map(({ name, mime, text, base64 }) => ({
    name, mime, ...(text !== undefined ? { text } : { base64 }),
  }));
  return {
    toolId: tool.id, title: tool.title, returnScope: request.returnScope, returnOrgId: request.returnOrgId,
    ...(request.projectId ? { workBinding: { projectId: request.projectId } } : {}),
    initialInput: {
      ...(request.question ? { keylineQuestion: request.question } : {}),
      ...(keylineMaterials.length ? { keylineMaterials } : {}),
      ...(keylineMaterials.length && tool.materialInput?.extractTables ? { keylineExtractTables: true } : {}),
    },
  };
}

export function partnerContinuationAttachments(request: InstallContinuation) {
  return request.materials.map(({ name, mime, text, base64, selectedText }) => {
    const bytes = text !== undefined ? new TextEncoder().encode(text) : Uint8Array.from(atob(base64!), c => c.charCodeAt(0));
    return { id: crypto.randomUUID(), name, type: mime, size: bytes.length, file: new File([bytes], name, { type: mime }),
      ...(selectedText ? { selectedText: text } : {}) };
  });
}
