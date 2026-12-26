import { extractBalancedJsonObject } from "./approval-explainer.ts";
import { CREDENTIAL_IN_MEMORY } from "./memory.ts";
import { evaluateMemoryWriteInProjectContext } from "./memory-write-guard.ts";
import {
  boundText,
  type AgentProfile,
  type MemoryLearningReceipt,
} from "./protocol.ts";
import { stripAgentDirectives } from "./text-sanitize.ts";

export interface SpecialistMemoryCuratorContext {
  agent: Pick<AgentProfile, "id" | "name" | "roleTitle" | "description" | "isSecretary" | "memoryMode"> & {
    mcpPolicy?: { memoryWrite?: boolean };
  };
  matterId: string;
  matterTitle: string;
  projectName?: string;
  projectSlug?: string;
  projectCwd?: string;
  triggerKind: "correction" | "approval_preference" | "deliverable_accepted";
  userText: string;
  assistantText?: string;
  existingAgentMemories: readonly { key: string; value: string }[];
  existingGlobalMemories: readonly { key: string; value: string }[];
}

export interface SpecialistMemoryCandidate {
  scope: "agent" | "global";
  key: string;
  value: string;
  reason?: string;
}

export interface ParsedSpecialistMemoryPlan {
  skip: boolean;
  reason?: string;
  entries: SpecialistMemoryCandidate[];
}

export type SpecialistMemoryCompleter = (
  systemPrompt: string,
  userPrompt: string,
  signal?: AbortSignal,
) => Promise<string | null>;

/** Rejects one-off / temporary instructions so autonomous learning never pollutes long-term memory. */
const EPHEMERAL_ONCE_RE =
  /(?:这一次|这次先|临时先|暂时先|先临时|just this once|for now only|temporarily skip|skip this time|only this time)/i;

/** Detects reusable cross-project domain craft, taste, formatting, or review preferences. */
const REUSABLE_CRAFT_CORRECTION_RE =
  /(?:(?:以后|往后|今后|下次|每次|默认|永远|统一|凡是|记住|切记|保持|不要再|别再).{0,32}(?:风格|语气|格式|结构|表格|先给结论|结论先行|单测|测试|mock|抽象|架构|注释|命名|审校|复核|review|中文|英文|简短|精简|别写废话|不写官话|严格|优先|禁止|不要|必须|一定)|(?:from now on|next time|always|never|by default|remember to|keep this style|prefer).{0,40}(?:style|tone|format|table|conclusion|test|mock|refactor|review|concise|brief|strict|avoid))/i;

export function detectHighSignalCraftSignal(
  text: string | undefined,
  triggerKind: SpecialistMemoryCuratorContext["triggerKind"],
): boolean {
  const clean = (text ?? "").trim();
  if (!clean || clean.length < 6 || clean.length > 4_000) return false;
  if (CREDENTIAL_IN_MEMORY.test(clean)) return false;
  if (EPHEMERAL_ONCE_RE.test(clean)) return false;
  if (triggerKind === "approval_preference") return true;
  return REUSABLE_CRAFT_CORRECTION_RE.test(clean);
}

const SPECIALIST_CURATOR_SYSTEM_PROMPT = `你是 Keyline 的「高信噪比跨项目经验提炼器」。
你的职责是：从用户在任务中的明确纠偏或采纳反馈中，提炼**极少量（0～2 条）、真正可跨项目复用的专业品味或偏好**。

## 严苛闸门（宁缺毋滥，不满足一律返回 skip: true）
1. **绝不沉淀项目专属知识**：任何提到具体项目名、仓库路径、分支名、接口路径、项目架构或具体业务实体的内容，必须跳过（这些归 Project Wiki，绝不污染伙伴或全局记忆）。
2. **绝不沉淀一次性指令**：如“这次先跳过测试”“帮我改一下这个按钮”等单次要求，必须跳过。
3. **绝不沉淀密钥、令牌、账号或敏感信息**。
4. **作用域精准分流**：
   - \`agent\`：属于当前专精伙伴的专业品味、工程红线、写作/分析风格、审校标准（可横跨所有项目复用，但只属于该专精领域，不污染其他专精）。
   - \`global\`：属于用户本人跨越所有领域的通用习惯（如全局语言、称呼、沟通简洁度）。
5. 如果现有记忆已覆盖同等含义，返回 \`skip: true\`。

严格只输出一个 JSON 对象：
{
  "skip": false,
  "reason": "简短说明",
  "entries": [
    { "scope": "agent", "key": "简短中文键名（<=24字）", "value": "清晰可执行的一句话跨项目经验（<=160字）", "reason": "提炼依据" }
  ]
}`;

export function buildSpecialistCuratorUserPrompt(ctx: SpecialistMemoryCuratorContext): string {
  const agentLines = ctx.existingAgentMemories.slice(0, 12).map((m) => `- ${m.key}: ${m.value}`).join("\n") || "（无）";
  const globalLines = ctx.existingGlobalMemories.slice(0, 12).map((m) => `- ${m.key}: ${m.value}`).join("\n") || "（无）";
  const isSpecialist = !ctx.agent.isSecretary && ctx.agent.id !== "agent:general" && ctx.agent.id !== "agent:coordinator";
  return [
    `当前伙伴：${ctx.agent.name}${ctx.agent.roleTitle ? `（${ctx.agent.roleTitle}）` : ""} [${isSpecialist ? "专精伙伴" : "默认总管"}]`,
    ctx.agent.description ? `伙伴职责：${boundText(ctx.agent.description, 200)}` : "",
    ctx.projectName ? `当前所在项目（注意：任何绑定该项目的细节都禁止写入）：${ctx.projectName}` : "",
    `触发来源：${ctx.triggerKind}`,
    `任务标题：${boundText(ctx.matterTitle, 120)}`,
    `用户原话：\n${boundText(stripAgentDirectives(ctx.userText), 1_500)}`,
    ctx.assistantText ? `助手前序回复节选：\n${boundText(stripAgentDirectives(ctx.assistantText), 800)}` : "",
    `该伙伴已有跨项目经验：\n${agentLines}`,
    `用户已有全局偏好：\n${globalLines}`,
  ].filter(Boolean).join("\n\n");
}

export function parseSpecialistMemoryPlan(
  raw: string | null | undefined,
  ctx: Pick<SpecialistMemoryCuratorContext, "agent" | "projectName" | "projectSlug" | "projectCwd">,
): ParsedSpecialistMemoryPlan {
  if (ctx.agent.mcpPolicy?.memoryWrite === false) {
    return { skip: true, reason: "当前伙伴已关闭记忆写入权限", entries: [] };
  }
  if (!raw?.trim()) return { skip: true, entries: [] };
  const jsonText = extractBalancedJsonObject(raw);
  if (!jsonText) return { skip: true, entries: [] };
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(jsonText) as Record<string, unknown>;
  } catch {
    return { skip: true, entries: [] };
  }
  if (parsed.skip === true || !Array.isArray(parsed.entries)) {
    return {
      skip: true,
      ...(typeof parsed.reason === "string" ? { reason: parsed.reason } : {}),
      entries: [],
    };
  }
  const isSpecialist = !ctx.agent.isSecretary && ctx.agent.id !== "agent:general" && ctx.agent.id !== "agent:coordinator";
  const valid: SpecialistMemoryCandidate[] = [];
  for (const item of parsed.entries) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const key = typeof rec.key === "string" ? boundText(rec.key.trim(), 48) : "";
    const value = typeof rec.value === "string" ? boundText(rec.value.trim(), 220) : "";
    if (!key || !value || value.length < 4) continue;
    if (CREDENTIAL_IN_MEMORY.test(key) || CREDENTIAL_IN_MEMORY.test(value)) continue;
    if (EPHEMERAL_ONCE_RE.test(value)) continue;

    // Zero-token guard: reject any project-specific paths, architecture, or project name leakage!
    if (ctx.projectName) {
      const guard = evaluateMemoryWriteInProjectContext({
        project: {
          id: ctx.projectSlug || ctx.projectName,
          name: ctx.projectName,
          slug: ctx.projectSlug || ctx.projectName.toLowerCase(),
          ...(ctx.projectCwd ? { defaultCwd: ctx.projectCwd } : {}),
        },
        scope: `agent:${ctx.agent.id}`,
        key,
        value,
      });
      if (guard.blocked) continue;
    }

    const rawScope = rec.scope === "global" ? "global" : "agent";
    // Enforce `private_only`: never allow writing to global memory!
    const effectiveScope: "agent" | "global" = ctx.agent.memoryMode === "private_only"
      ? "agent"
      : (rawScope === "agent" && !isSpecialist && ctx.agent.memoryMode === "shared_global"
        ? "global"
        : rawScope);
    valid.push({
      scope: effectiveScope,
      key,
      value,
      ...(typeof rec.reason === "string" && rec.reason.trim() ? { reason: boundText(rec.reason.trim(), 120) } : {}),
    });
    if (valid.length >= 2) break;
  }
  return {
    skip: valid.length === 0,
    ...(typeof parsed.reason === "string" ? { reason: parsed.reason } : {}),
    entries: valid,
  };
}

export async function curateSpecialistMemory(
  ctx: SpecialistMemoryCuratorContext,
  complete: SpecialistMemoryCompleter,
  signal?: AbortSignal,
): Promise<ParsedSpecialistMemoryPlan> {
  if (ctx.agent.mcpPolicy?.memoryWrite === false) {
    return { skip: true, reason: "当前伙伴已关闭记忆写入权限", entries: [] };
  }
  if (!detectHighSignalCraftSignal(ctx.userText, ctx.triggerKind)) {
    return { skip: true, reason: "未命中高信号可复用经验条件", entries: [] };
  }
  const userPrompt = buildSpecialistCuratorUserPrompt(ctx);
  const raw = await complete(SPECIALIST_CURATOR_SYSTEM_PROMPT, userPrompt, signal);
  return parseSpecialistMemoryPlan(raw, ctx);
}

export function buildMemoryLearningReceipt(params: {
  id: string;
  scope: string;
  agentName?: string;
  agentId?: string;
  projectId?: string;
  rootTaskId?: string;
  key: string;
  value: string;
  previousValue?: string | null;
  undone?: boolean;
  at?: number;
}): MemoryLearningReceipt {
  const isAgentScope = params.scope.startsWith("agent:");
  const scopeLabel = isAgentScope
    ? `${params.agentName || "专精伙伴"} 跨项目经验`
    : "全局偏好";
  return {
    id: params.id,
    scope: params.scope,
    scopeLabel,
    key: params.key,
    summary: boundText(`${params.key}：${params.value}`, 140),
    ...(params.agentId ? { agentId: params.agentId } : {}),
    ...(params.projectId ? { projectId: params.projectId } : {}),
    ...(params.rootTaskId ? { rootTaskId: params.rootTaskId } : {}),
    ...(params.previousValue !== undefined ? { previousValue: params.previousValue } : {}),
    ...(params.undone !== undefined ? { undone: params.undone } : {}),
    createdAt: params.at ?? Date.now(),
  };
}
