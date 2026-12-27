import { existsSync, statSync } from "node:fs";
import { boundText, type AgentProfile, type MatterDocument, type RunUsage } from "./protocol.ts";

export const INDEPENDENT_VERIFY_MAX_OBJECTIVE_CHARS = 6_000;
export const INDEPENDENT_VERIFY_MAX_DELIVERABLE_CHARS = 16_000;
export const INDEPENDENT_VERIFY_MAX_FOCUS_CHARS = 2_000;
export const INDEPENDENT_VERIFY_MAX_DOCUMENT_CHARS = 8_000;
export const INDEPENDENT_VERIFY_MAX_DOCUMENTS = 6;
export const INDEPENDENT_VERIFY_MAX_PATHS = 12;
export const INDEPENDENT_VERIFY_DEFAULT_TIMEOUT_MS = 600_000;

export interface IndependentVerifyRequest {
  objective: string;
  deliverable?: string;
  focusPoints?: string;
  targetPaths?: string[];
  documentIds?: string[];
  reviewerAgentId?: string;
  reviewerProviderId?: string;
  /**
   * Optional agentId that should automatically receive control back once this review finishes
   * without handing off further.
   */
  returnToAgentId?: string;
  /**
   * Optional strict read-only sandbox flag.
   * Inside a Matter group chat this defaults to false so the reviewer keeps their normal
   * inspection commands/MCP tools (git/MR CLIs, project tools, etc.) while prompt discipline
   * keeps the review non-destructive unless the user asks otherwise.
   */
  readOnly?: boolean;
  /**
   * Optional synchronous override; inside a Matter, `independent_verify` defaults to dispatching
   * a visible, non-blocking group-chat review turn so the reviewer partner speaks directly in
   * the conversation stream without hitting short MCP tool timeouts.
   */
  synchronous?: boolean;
}

export interface IndependentVerifyCheckedDoc {
  id: string;
  title: string;
  kind: string;
  currentRevision: number;
}

export interface IndependentVerifyCheckedPath {
  requested: string;
  resolved: string;
  exists: boolean;
  kind: "file" | "directory" | "missing";
}

export type IndependentVerifyResult =
  | {
    ok: true;
    dispatched: true;
    isolatedContext: true;
    readOnly: boolean;
    reviewTaskId: string;
    reviewerAgentId: string;
    reviewerAgentName: string;
    reviewerProviderId?: string;
    reviewerProviderName?: string;
    sameAgentAsCaller: boolean;
    sameProviderAsCaller?: boolean;
    checkedDocuments: IndependentVerifyCheckedDoc[];
    checkedPaths: string[];
    hopCount?: number;
    maxHops?: number;
    remainingHops?: number;
    message: string;
  }
  | {
    ok: true;
    dispatched?: false;
    isolatedContext: true;
    readOnly: boolean;
    reviewerAgentId: string;
    reviewerAgentName: string;
    reviewerProviderId: string;
    reviewerProviderName: string;
    sameAgentAsCaller: boolean;
    sameProviderAsCaller: boolean;
    checkedDocuments: IndependentVerifyCheckedDoc[];
    checkedPaths: string[];
    durationMs: number;
    report: string;
    usage?: RunUsage;
  };

export function normalizeIndependentVerifyInput(raw: Record<string, unknown>): IndependentVerifyRequest {
  const objective = typeof raw.objective === "string" ? raw.objective.trim() : "";
  if (!objective) {
    throw new Error("请提供 objective（原始目标、需求或验收标准），以便独立复核对照核验。");
  }
  const deliverable = typeof raw.deliverable === "string" && raw.deliverable.trim()
    ? boundText(raw.deliverable.trim(), INDEPENDENT_VERIFY_MAX_DELIVERABLE_CHARS)
    : undefined;
  const focusPoints = typeof raw.focusPoints === "string" && raw.focusPoints.trim()
    ? boundText(raw.focusPoints.trim(), INDEPENDENT_VERIFY_MAX_FOCUS_CHARS)
    : undefined;
  const targetPaths = Array.isArray(raw.targetPaths)
    ? [...new Set(
      raw.targetPaths
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .map((item) => item.trim()),
    )].slice(0, INDEPENDENT_VERIFY_MAX_PATHS)
    : [];
  const documentIds = Array.isArray(raw.documentIds)
    ? [...new Set(
      raw.documentIds
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .map((item) => item.trim()),
    )].slice(0, INDEPENDENT_VERIFY_MAX_DOCUMENTS)
    : [];
  const reviewerAgentId = typeof raw.reviewerAgentId === "string" && raw.reviewerAgentId.trim()
    ? raw.reviewerAgentId.trim()
    : undefined;
  const reviewerProviderId = typeof raw.reviewerProviderId === "string" && raw.reviewerProviderId.trim()
    ? raw.reviewerProviderId.trim()
    : undefined;
  const returnToAgentId = typeof raw.returnToAgentId === "string" && raw.returnToAgentId.trim()
    ? raw.returnToAgentId.trim()
    : undefined;
  const readOnly = typeof raw.readOnly === "boolean" ? raw.readOnly : undefined;
  const synchronous = typeof raw.synchronous === "boolean" ? raw.synchronous : undefined;

  return {
    objective: boundText(objective, INDEPENDENT_VERIFY_MAX_OBJECTIVE_CHARS),
    ...(deliverable ? { deliverable } : {}),
    ...(focusPoints ? { focusPoints } : {}),
    ...(targetPaths.length ? { targetPaths } : {}),
    ...(documentIds.length ? { documentIds } : {}),
    ...(reviewerAgentId ? { reviewerAgentId } : {}),
    ...(reviewerProviderId ? { reviewerProviderId } : {}),
    ...(returnToAgentId ? { returnToAgentId } : {}),
    ...(readOnly !== undefined ? { readOnly } : {}),
    ...(synchronous !== undefined ? { synchronous } : {}),
  };
}

export function inspectTargetPaths(
  paths: readonly string[],
  resolvePath: (rawPath: string) => string,
): IndependentVerifyCheckedPath[] {
  return paths.map((requested) => {
    const resolved = resolvePath(requested);
    if (!resolved || !existsSync(resolved)) {
      return { requested, resolved: resolved || requested, exists: false, kind: "missing" };
    }
    try {
      const stat = statSync(resolved);
      return {
        requested,
        resolved,
        exists: true,
        kind: stat.isDirectory() ? "directory" : "file",
      };
    } catch {
      return { requested, resolved, exists: false, kind: "missing" };
    }
  });
}

export function buildIndependentVerifySystemPrompt(params: {
  reviewerAgent: Pick<AgentProfile, "name"> & { roleTitle?: string };
  resolvedRolePrompt?: string;
  sameAgentAsCaller: boolean;
  /** A handoff can continue a review. Direct independent_verify runs use a new session. */
  freshSession?: boolean;
  readOnly?: boolean;
}): string {
  const roleLine = params.reviewerAgent.roleTitle?.trim()
    ? `「${params.reviewerAgent.name}」（${params.reviewerAgent.roleTitle.trim()}）`
    : `「${params.reviewerAgent.name}」`;
  const strictReadOnly = params.readOnly === true;

  const lines: string[] = [
    `由${roleLine}${params.sameAgentAsCaller ? "自行复查" : "协助核查"}。`,
    params.freshSession === false
      ? "可沿用自己在本任务中的会话，结合上次问题和最新材料逐项复验。"
      : "本次从新会话开始。可能附有任务摘要和先前结论，请对照原件自行判断。",
    strictReadOnly
      ? "本次为严格只读模式。只汇报核查结果，禁止创建、修改、删除文件、外发或转派修改。"
      : "默认只给核查意见，不返工、不转派修改、不对外提交。只有用户明确授权修改时才可在范围内修正并验证。",
    "按用户最新要求和限定范围核对方案、文档、报告、调研结论、数据、媒体、代码或操作结果。首轮查全实质问题，关注遗漏、事实和口径不一致、推理错误及实际使用风险。复验聚焦上次问题与改动带来的新风险。",
    "以原始材料、计算或实际执行回执为依据。缺少原件或未完成验证的部分单列为【未能核实】，说明原因。不要将摘要、工具已启动或提交动作当作成功凭据。",
    "【必须关注】按严重程度列出问题、位置、证据、影响和修正建议。风格偏好与低概率推测不要列为阻塞项。有价值的改进放在【建议优化】，已查证的关键项放在【核实通过】。未发现明显问题就直接说明，无需凑数。",
  ];

  const rolePrompt = params.resolvedRolePrompt?.trim();
  if (rolePrompt) {
    lines.push(
      `\n## 复核者专业视角参考（仅作为领域审视标准，须服从上述独立客观原则）\n${boundText(rolePrompt, 2_400)}`,
    );
  }

  return lines.join("\n");
}

export interface IndependentVerifyArtifactRef {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes?: number;
}

export function buildIndependentVerifyUserPrompt(params: {
  objective: string;
  deliverable?: string;
  focusPoints?: string;
  documents?: readonly Pick<MatterDocument, "id" | "title" | "kind" | "currentRevision" | "content">[];
  artifacts?: readonly IndependentVerifyArtifactRef[];
  checkedPaths?: readonly IndependentVerifyCheckedPath[];
}): string {
  const sections: string[] = [
    `## 原始目标与要求\n${params.objective}`,
  ];

  if (params.focusPoints?.trim()) {
    sections.push(`## 用户特别关注的检查点\n${params.focusPoints.trim()}`);
  }

  if (params.deliverable?.trim()) {
    sections.push(`## 待复核交付内容\n${params.deliverable.trim()}`);
  }

  if (params.documents && params.documents.length > 0) {
    const docBlocks = params.documents.map((doc) => [
      `### 文档：${doc.title}（${doc.kind} · v${doc.currentRevision} · id: ${doc.id}）`,
      boundText(doc.content.trim() || "(空文档)", INDEPENDENT_VERIFY_MAX_DOCUMENT_CHARS),
    ].join("\n"));
    sections.push(`## 待复核关联文档\n${docBlocks.join("\n\n")}`);
  }

  if (params.artifacts && params.artifacts.length > 0) {
    const artifactLines = params.artifacts.slice(0, 16).map((art) => {
      const sizeText = typeof art.sizeBytes === "number" && Number.isFinite(art.sizeBytes)
        ? ` · ${art.sizeBytes} bytes`
        : "";
      return `- ${art.name}（id: ${art.id} · ${art.mimeType}${sizeText}）`;
    });
    sections.push(
      `## 本事项已产出的交付产物（可调用 \`artifact_read\` 检查原件）\n${artifactLines.join("\n")}`,
    );
  }

  if (params.checkedPaths && params.checkedPaths.length > 0) {
    const pathLines = params.checkedPaths.map((entry) => {
      if (!entry.exists) {
        return `- ${entry.requested}（路径不存在或不可读：${entry.resolved}）`;
      }
      return `- ${entry.resolved}（${entry.kind === "directory" ? "目录" : "文件"}，请直接核实）`;
    });
    sections.push(`## 待核实工作区路径\n${pathLines.join("\n")}`);
  }

  sections.push("请核对上述材料，直接说明结论、依据和未能核实的范围。");
  return sections.join("\n\n");
}
