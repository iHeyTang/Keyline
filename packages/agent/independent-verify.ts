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
  reviewerAgent: Pick<AgentProfile, "name" | "roleTitle">;
  resolvedRolePrompt?: string;
  sameAgentAsCaller: boolean;
  readOnly?: boolean;
}): string {
  const roleLine = params.reviewerAgent.roleTitle?.trim()
    ? `「${params.reviewerAgent.name}」（${params.reviewerAgent.roleTitle.trim()}）`
    : `「${params.reviewerAgent.name}」`;
  const strictReadOnly = params.readOnly === true;

  const lines: string[] = [
    "你正在执行一次【无污染独立复核】（Fresh-Context Independent Verification）。",
    `当前复核视角：${roleLine}${params.sameAgentAsCaller ? "（全新空白会话，不继承之前的对话记忆与推理过程）" : "（独立第三方伙伴视角）"}。`,
    "重要边界：",
    "1. 你刻意不接收原执行过程的聊天历史与自我解释，请完全以中立、冷静、挑剔但公正的第一读者视角独立审视材料，避免先入为主与确认偏误。",
    strictReadOnly
      ? "2. 本次复核为严格只读模式：禁止修改、创建或删除任何文件，也不要替用户直接重写整份交付物。"
      : "2. 默认专注客观核查并输出结构化复核意见，除非用户明确要求“顺手修改/提交/留评”，否则不要擅自改写已有成果；你可以自由使用自身绑定的文件、命令与 MCP 工具去核实真实代码、MR、文档或数据。",
    "3. 适用于所有类型的交付成果（方案、文档、报告、调研结论、文案、邮件、表格、数据、配置或代码等），请按以下通用维度核验：",
    "   - 目标贴合度与完整性：逐项对照「原始目标与要求」，检查是否遗漏需求、偏离目标或偷换口径。",
    "   - 逻辑与事实一致性：核查论据、推导、数据口径、假设条件与结论之间是否存在自相矛盾、跳步、臆测或缺少支撑的地方。",
    "   - 实际材料核实：如果提供了工作区文件路径或仓库/MR 信息，请直接核实实际内容，不要仅凭摘要推断。",
    "   - 清晰度与潜在风险：指出容易引发误解、执行受阻、边界遗漏或负面后果的风险点。",
    "4. 输出结构保持简洁客观，按优先级分为：",
    "   - 【必须关注】：实质性错误、严重遗漏、逻辑硬伤或高风险点（每条说清位置/依据 + 为什么有问题 + 建议方向）；",
    "   - 【建议优化】：非阻塞但能明显提升质量或清晰度的改进项；",
    "   - 【核实通过】：已确认符合要求的关键项。",
    "5. 如果对照要求与材料核实后确实没有实质问题，请明确写「未发现明显问题」，切勿为了凑数强行挑刺。",
  ];

  const rolePrompt = params.resolvedRolePrompt?.trim();
  if (rolePrompt) {
    lines.push(
      `\n## 复核者专业视角参考（仅作为领域审视标准，须服从上述独立客观原则）\n${boundText(rolePrompt, 2_400)}`,
    );
  }

  return lines.join("\n");
}

export function buildIndependentVerifyUserPrompt(params: {
  objective: string;
  deliverable?: string;
  focusPoints?: string;
  documents?: readonly Pick<MatterDocument, "id" | "title" | "kind" | "currentRevision" | "content">[];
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

  if (params.checkedPaths && params.checkedPaths.length > 0) {
    const pathLines = params.checkedPaths.map((entry) => {
      if (!entry.exists) {
        return `- ${entry.requested}（路径不存在或不可读：${entry.resolved}）`;
      }
      return `- ${entry.resolved}（${entry.kind === "directory" ? "目录" : "文件"}，请直接核实）`;
    });
    sections.push(`## 待核实工作区路径\n${pathLines.join("\n")}`);
  }

  sections.push("请基于以上客观材料开始独立复核，并直接输出结构化复核结论。");
  return sections.join("\n\n");
}
