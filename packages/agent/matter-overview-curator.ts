import { createHash } from "node:crypto";
import { replyContainsScopeSplitAction } from "./a2ui.ts";
import type {
  Artifact,
  BackgroundTask,
  MatterDocument,
  MatterLedgerDeliverable,
  MatterLedgerDeliverableKind,
  MatterLedgerDeliverableStatus,
  MatterLedgerItem,
  MatterLedgerItemStatus,
  MatterLedgerTurnDelta,
  MatterScopeDriftSuggestion,
  MatterWorkingLedger,
  MatterWorkingLedgerCuratorMeta,
} from "./protocol.ts";
import { clipLedgerText, isTransientProcessDecision } from "./matter-ledger.ts";
import { stripAgentDirectives } from "./text-sanitize.ts";

const MAX_CURATED_ITEMS = 8;
const MAX_CURATED_DELIVERABLES = 8;
const MAX_TURN_DELTAS = 24;
const SAFE_HREF_RE = /^(?:keyline:\/\/|https?:\/\/)/i;
const EXTERNAL_HTTP_RE = /^https?:\/\//i;
const LOCAL_KEYLINE_DOC_OR_ART_RE = /^keyline:\/\/(?:doc|artifact)\//i;

function isRedundantLocalDeliverable(del: { id?: string; kind: MatterLedgerDeliverableKind; href?: string }): boolean {
  const href = del.href?.trim();
  if (href && LOCAL_KEYLINE_DOC_OR_ART_RE.test(href)) return true;
  if (del.id && (del.id.startsWith("doc:") || del.id.startsWith("art:"))) return true;
  if (del.kind === "commit") return true;
  if (del.kind === "branch" && (!href || !EXTERNAL_HTTP_RE.test(href))) return true;
  if ((del.kind === "doc" || del.kind === "artifact") && (!href || !EXTERNAL_HTTP_RE.test(href))) return true;
  return false;
}

const VALID_ITEM_STATUS = new Set<MatterLedgerItemStatus>([
  "todo",
  "in_progress",
  "partial",
  "done",
  "deferred",
  "blocked",
]);

const VALID_DELIVERABLE_KIND = new Set<MatterLedgerDeliverableKind>([
  "mr",
  "pr",
  "branch",
  "commit",
  "doc",
  "artifact",
  "link",
]);

const VALID_DELIVERABLE_STATUS = new Set<MatterLedgerDeliverableStatus>([
  "draft",
  "open",
  "merged",
  "closed",
  "ready",
  "unknown",
]);

export interface CuratedOverviewItemInput {
  id?: string;
  title: string;
  status: MatterLedgerItemStatus;
  summary?: string;
  scopes?: string[];
  deliverableIds?: string[];
}

export interface CuratedOverviewDeliverableInput {
  id?: string;
  kind: MatterLedgerDeliverableKind;
  label: string;
  scope?: string;
  status: MatterLedgerDeliverableStatus;
  href?: string;
  note?: string;
  itemIds?: string[];
}

export interface CuratedScopeDriftInput {
  suggestedTitle: string;
  reason: string;
  suggestedBrief: string;
  itemIds?: string[];
  suggestedProjectId?: string;
  suggestedAgentId?: string;
}

export interface CuratedOverviewSnapshot {
  skip?: boolean;
  goalSummary?: string;
  activeFocusItemId?: string | null;
  items: CuratedOverviewItemInput[];
  deliverables: CuratedOverviewDeliverableInput[];
  scopeDrift?: CuratedScopeDriftInput | null;
  deltaSummary?: string;
}

export interface OverviewCuratorTurnInput {
  taskId: string;
  kind: "matter" | "followup";
  at: number;
  userPrompt?: string;
  assistantText?: string;
}

export interface OverviewCuratorContext {
  matterTitle: string;
  matterBrief: string;
  matterPhase?: string;
  existingLedger?: MatterWorkingLedger;
  turns: readonly OverviewCuratorTurnInput[];
  subtasks?: ReadonlyArray<{ title: string; status: string }>;
  documents?: readonly MatterDocument[];
  artifacts?: readonly Artifact[];
  activeProjects?: ReadonlyArray<{ id: string; name: string }>;
  activeAgents?: ReadonlyArray<{ id: string; name: string; roleTitle?: string }>;
  fullHistory?: boolean;
  /** Optional explicit user instruction / freshly verified facts to prioritize during curation. */
  userInstruction?: string;
  /** True when the user explicitly asked in chat to reorganize/edit the overview, allowing updates to user-locked entries. */
  allowModifyUserLocked?: boolean;
}

export type OverviewCuratorCompleter = (
  systemPrompt: string,
  userPrompt: string,
  signal?: AbortSignal,
) => Promise<string | null>;

function normalizeMatchKey(raw: string): string {
  return raw
    .replace(/^\s*(?:\d+\s*[.、)\]]|[(（]\d+[)）]|[-*•])\s*/, "")
    .replace(/[`*_~「」『』【】[\]]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function makeStableId(prefix: string, seed: string): string {
  const cleanAscii = seed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28);
  const hash = createHash("sha256").update(seed.trim().toLowerCase()).digest("hex").slice(0, 8);
  return cleanAscii ? `${prefix}-${cleanAscii}-${hash}` : `${prefix}-${hash}`;
}

function sanitizeHref(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4_096) return undefined;
  if (!SAFE_HREF_RE.test(trimmed)) return undefined;
  return trimmed;
}

function deliverableCanonicalKey(d: Pick<MatterLedgerDeliverable, "kind" | "label" | "scope" | "href">): string | undefined {
  if (d.href) {
    const cleanHref = d.href.trim().replace(/\/+$/, "").toLowerCase();
    const mrUrl = cleanHref.match(/([^/]+)\/-\/merge_requests\/(\d+)/);
    if (mrUrl) return `mr:${mrUrl[1]}:!${mrUrl[2]}`;
    const prUrl = cleanHref.match(/([^/]+)\/pull\/(\d+)/);
    if (prUrl) return `pr:${prUrl[1]}:#${prUrl[2]}`;
    return `href:${cleanHref}`;
  }
  const refMatch = d.label.match(/([!#])(\d{1,7})\b/);
  if (refMatch && (d.kind === "mr" || d.kind === "pr")) {
    const scopeToken = (d.scope || d.label.slice(0, refMatch.index ?? 0))
      .replace(/(?:草稿|draft|wip|mr|pr|合并请求|拉取请求|仓库|repo)/gi, "")
      .replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, "")
      .toLowerCase();
    return `${d.kind}:${scopeToken || "default"}:${refMatch[1]}${refMatch[2]}`;
  }
  return undefined;
}

function inferDeliverableKind(label: string, href?: string): MatterLedgerDeliverableKind {
  const hay = `${label} ${href ?? ""}`.toLowerCase();
  if (/merge_requests|\bmr\b|!\d{1,7}\b/.test(hay)) return "mr";
  if (/\/pull\/\d+|\bpr\b|#\d{1,7}\b/.test(hay)) return "pr";
  if (/keyline:\/\/artifact\//.test(hay)) return "artifact";
  if (/keyline:\/\/doc\/|\.md\b|文档|plan|spec|review/.test(hay)) return "doc";
  if (/\b(?:feat|fix|chore|release)\/|\bbranch\b|分支/.test(hay)) return "branch";
  if (/\bcommit\b|提交\s*[0-9a-f]{7,}/i.test(hay)) return "commit";
  return "link";
}

function clipBlock(raw: string | undefined, maxChars: number): string {
  if (!raw) return "";
  const cleaned = stripAgentDirectives(raw).trim();
  if (!cleaned) return "";
  const chars = Array.from(cleaned);
  if (chars.length <= maxChars) return cleaned;
  const headCount = Math.floor(maxChars * 0.72);
  const tailCount = Math.max(0, maxChars - headCount - 16);
  if (tailCount < 80) {
    return `${chars.slice(0, maxChars - 1).join("").trimEnd()}…`;
  }
  return `${chars.slice(0, headCount).join("").trimEnd()}\n…（中间省略）…\n${chars.slice(chars.length - tailCount).join("").trimStart()}`;
}

const OVERVIEW_TARGET_RE = /(?:任务概览|概览|事项清单|事项列表|任务清单|工作项|任务进度|活账本|账本|\boverview\b|\bledger\b)/i;
const OVERVIEW_CURATE_ACTION_RE = /(?:重新整理|重新梳理|整理|梳理|重整|重置|重构|清理|清空|合并|精简|去重|更新|修改|调整|删掉|删除|移除|核对|同步|汇总|归纳|\bcurate\b|\breorganize\b|\bclean\s*up\b|\brebuild\b|\bdedupe\b|\bmerge\b|\breset\b|\bsync\b)/i;

/**
 * Detect whether a user's latest chat message explicitly asks to organize, clean up, merge,
 * or adjust the Matter's Overview so post-turn curation can automatically upgrade to full-history
 * convergence with the user's instruction prioritized (even if the task agent didn't call the tool).
 */
export function detectExplicitOverviewCurationInstruction(userText?: string): string | undefined {
  if (!userText) return undefined;
  const cleaned = stripAgentDirectives(userText).trim();
  if (!cleaned) return undefined;
  if (!OVERVIEW_TARGET_RE.test(cleaned) || !OVERVIEW_CURATE_ACTION_RE.test(cleaned)) {
    return undefined;
  }
  return clipBlock(cleaned, 800);
}

/**
 * Lightweight pre-filter before calling the System Assistant model automatically after a turn.
 * Keeps trivial 1-turn Q&As zero-cost and completely clean without creating empty/noisy overviews.
 */
export function shouldAutoCurateMatterOverview(params: {
  existingLedger?: MatterWorkingLedger;
  rootTask: BackgroundTask;
  followups: readonly BackgroundTask[];
  subtasks?: readonly BackgroundTask[];
  documents?: readonly MatterDocument[];
  artifacts?: readonly Artifact[];
  latestResultText?: string;
}): boolean {
  const latestRaw = params.latestResultText ?? params.rootTask.result?.text ?? "";
  // When the latest turn was purely a scope-split pause card and there is no existing ledger,
  // skip auto-curation so we don't create a noisy overview from an unaccepted off-topic prompt.
  if (!params.existingLedger && replyContainsScopeSplitAction(latestRaw) && params.followups.length <= 1) {
    return false;
  }
  if (params.existingLedger) return true;
  if (params.followups.length > 0) return true;
  if ((params.subtasks?.length ?? 0) > 0) return true;
  if ((params.documents ?? []).some((d) => d.status !== "archived")) return true;
  if ((params.artifacts?.length ?? 0) > 0) return true;

  const text = stripAgentDirectives(latestRaw).trim();
  if (!text) return false;
  if (Array.from(text).length >= 500) return true;
  if (/https?:\/\/[^\s)]+|(?:MR|PR)\s*[!#]\d+/i.test(text)) return true;
  const structuredLineCount = text
    .split(/\r?\n/)
    .filter((line) => /^\s*(?:\d+[.、)]|[-*•]|\[[ xX]\])\s+\S/.test(line))
    .length;
  return structuredLineCount >= 3;
}

export const OVERVIEW_CURATOR_SYSTEM_PROMPT = [
  "你是 Keyline 软件内置的「任务概览整理器」（后台系统服务，不直接面向用户对话）。",
  "你的唯一职责：基于任务的原始目标、当前已有概览以及对话进展，输出一份**极简、准确、去重收敛、一眼看懂**的任务全局概览 JSON。",
  "",
  "严格遵守以下整理准则：",
  "1. 【事项 items — 宁缺毋滥，必须收敛】",
  "   - 只保留真正需要跟进的**顶层工作项**（理想 2~5 条，最多不超过 8 条），优先聚焦仍未收口或阻塞的事项。",
  "   - **严禁**把正文里的普通对比分析表、调研维度、排查过程中的细碎中间步骤、解释性条目拆成事项。",
  "   - **必须合并去重**：语义相同或属于同一工作项的条目必须合并为一条，尽量复用已有 `id`；已经过时、被取代或拆得过细的旧条目请直接合并或删掉，不要只增不减。",
  "   - 标题简短明确（≤ 24 字）；`summary` 最多 1 句（≤ 70 字）说清当前状态或卡点，无必要补充可省略。",
  "   - 状态必须诚实准确：`done`（明确完成）、`in_progress`（正在推进）、`partial`（只完成一部分且明确有剩余）、`todo`（明确列为待做但未开始）、`deferred`（用户明确说暂缓/先不做）、`blocked`（卡在待确认或外部依赖）。",
  "   - **严禁误收未采纳的偏题分流轮次**：如果最新一轮回复带有「分流暂停轮次」标记（即伙伴判断用户新诉求偏离当前任务目标、已停手建议另开新任务，且用户尚未回复“就在本任务继续”），**绝对不要**把该偏题诉求写进 `items` 或改写 `goalSummary`，保持原有主线概览干净无污染。",
  "   - 如果整个任务只是一次普通问答/单轮咨询，没有需要追踪的工作项，请让 `items` 返回 `[]`，切勿为了凑数强行拆项。",
  "2. 【外部链接 deliverables — 仅收真正需要跳转或跟踪的外部交付，严禁与「文件」/Git 重复】",
  "   - 只收录本任务实际推进或交付的**外部远端项**：远端 MR/PR（`mr`/`pr`）或外部网页链接（如飞书文档、Figma、Jira、线上预览 URL，带 `https://` 的 `link`），最多 8 条。",
  "   - **严禁收录本地文档、本地附件、本地 Git commit 或本地分支名**：Keyline 内部文档（`keyline://doc/...`）、交付附件（`keyline://artifact/...`）已有专门的「文件」面板管理；本地提交与分支已有 Git / Worktree 面板管理，**不要**抄进 `deliverables`。",
  "   - **严禁误抓**：正文中仅作为背景参考、顺口提及的他人 PR/MR/链接，**不要**放进 `deliverables`。",
  "   - 同一个 MR/PR 或外部链接必须合并为一条，保留最新状态（`draft`/`open`/`merged`/`closed`/`ready`/`unknown`）和原样 `href`，绝不编造不存在的链接。",
  "3. 【尊重用户手动编辑】",
  "   - 已有概览中标记 `userLocked: true` 的事项或产出，必须保留其 `id`、`title`/`label` 与 `status`（除非用户在最新对话里明确要求修改）。",
  "4. 【简洁目标摘要 goalSummary】",
  "   - 用 1 句清晰精炼的话概括当前任务目标与整体态势（≤ 80 字）。如果纯粹是极短闲聊且无任何事项/产出，可设 `\"skip\": true`。",
  "5. 【多轮渐进偏题识别 scopeDrift — 宁缺毋滥，严守高门槛】",
  "   - 仅当对话已有 ≥2 轮（含至少 1 轮跟进），且你明确观察到任务里**已经长出了一个与原始任务目标（标题/原始需求）明显无关的独立支线工作流**（例如：在 A 任务里不知不觉开始推进 B 项目的新功能、另起一个全新交付物，或原目标已完成后又延续出一个完全不同的新话题）且该支线仍有待推进内容时，才输出 `scopeDrift` 对象提醒用户可一键拆出为新任务。",
  "   - **以下情况一律设 `\"scopeDrift\": null`**：单轮对话、围绕原目标的正常延伸与根因排查、顺口一问且已答完的小插曲、或者已经全部完结无需继续推进的历史支线；把握不大时一律输出 `null`。",
  "   - 若最新一轮伙伴已经发出了分流暂停卡且用户还没拍板，同样设 `\"scopeDrift\": null`（不要在概览重复弹一次）。",
  "   - 输出 `scopeDrift` 时，`suggestedBrief` 必须是一段自包含、可直接派发给新任务的精炼说明（带上必要的上下文背景），`itemIds` 仅填当前 `items` 中确实属于该偏离支线的条目 id，`suggestedProjectId` / `suggestedAgentId` 仅在高度确定且存在于下方参考列表时填写。",
  "6. 【输出格式】",
  "   - 严格只输出 1 个合法 JSON 对象，不要输出任何额外说明或 Markdown 代码块。",
  "   - Schema：",
  '     {"skip":false,"goalSummary":"...","activeFocusItemId":"item-id-or-null","items":[{"id":"...","title":"...","status":"done|in_progress|partial|todo|deferred|blocked","summary":"...","scopes":["..."],"deliverableIds":["..."]}],"deliverables":[{"id":"...","kind":"mr|pr|branch|commit|doc|artifact|link","label":"...","scope":"...","status":"draft|open|merged|closed|ready|unknown","href":"...","note":"...","itemIds":["..."]}],"scopeDrift":null,"deltaSummary":"一句话说明本轮概览变化（可选，≤60字）"}',
  '   - 当确认存在渐进偏题时，`scopeDrift` 格式为：{"suggestedTitle":"≤36字新任务标题","reason":"一句话说明为何偏离原任务目标（≤100字）","suggestedBrief":"整理好的自包含新任务描述（≤800字）","itemIds":["item-id"],"suggestedProjectId":"可选项目ID","suggestedAgentId":"可选伙伴ID"}',
].join("\n");

export function buildOverviewCuratorUserPrompt(ctx: OverviewCuratorContext): string {
  const sections: string[] = [];

  sections.push(
    [
      "【任务基本信息】",
      `标题：${clipLedgerText(ctx.matterTitle, 120)}`,
      ...(ctx.matterPhase ? [`当前阶段：${ctx.matterPhase}`] : []),
      ...(ctx.matterBrief.trim() ? [`原始需求：\n${clipBlock(ctx.matterBrief, 800)}`] : []),
    ].join("\n"),
  );

  if (ctx.userInstruction?.trim()) {
    sections.push(
      [
        "【本轮用户明确整理要求（最高优先级，请严格按此收敛和调整概览）】",
        clipBlock(ctx.userInstruction, 1_400),
        ...(ctx.allowModifyUserLocked
          ? ["（注：本次由用户明确发起概览调整，若上述要求涉及合并、改写或移除带 userLocked 的旧条目，请按用户最新要求执行。）"]
          : []),
      ].join("\n"),
    );
  }

  if (ctx.existingLedger) {
    const compactExisting = {
      goalSummary: ctx.existingLedger.goalSummary ?? null,
      activeFocusItemId: ctx.existingLedger.activeFocusItemId ?? null,
      items: ctx.existingLedger.items.map((it) => ({
        id: it.id,
        title: it.title,
        status: it.status,
        ...(it.summary ? { summary: it.summary } : {}),
        ...(it.scopes?.length ? { scopes: it.scopes } : {}),
        ...(it.deliverableIds?.length ? { deliverableIds: it.deliverableIds } : {}),
        ...(it.source === "user" ? { userLocked: true } : {}),
      })),
      deliverables: ctx.existingLedger.deliverables
        .filter((d) => d.source === "user" || !isRedundantLocalDeliverable(d))
        .map((d) => ({
          id: d.id,
          kind: d.kind,
          label: d.label,
          ...(d.scope ? { scope: d.scope } : {}),
          status: d.status,
          ...(d.href ? { href: d.href } : {}),
          ...(d.note ? { note: d.note } : {}),
          ...(d.itemIds?.length ? { itemIds: d.itemIds } : {}),
          ...(d.source === "user" ? { userLocked: true } : {}),
        })),
    };
    sections.push(`【当前已有概览（请在此基础上收敛、去重、更新状态并淘汰噪音）】\n${JSON.stringify(compactExisting, null, 2)}`);
  } else {
    sections.push("【当前已有概览】\n（尚无概览，请首次提炼；若为简单问答请保持 items/deliverables 为空）");
  }

  const activeDocs = (ctx.documents ?? []).filter((d) => d.status !== "archived").slice(0, 6);
  if (activeDocs.length > 0) {
    const docTitles = activeDocs.map((doc) => `「${clipLedgerText(doc.title, 48)}」(${doc.status === "draft" ? "草稿" : "已定稿"})`).join("、");
    sections.push(`【已由「文件」面板管理的本地文档（仅供理解上下文，勿抄入 deliverables）】\n${docTitles}`);
  }

  if (ctx.subtasks && ctx.subtasks.length > 0) {
    const subLines = ctx.subtasks.slice(0, 10).map((s) => `- [${s.status}] ${clipLedgerText(s.title, 80)}`);
    sections.push(`【内部子任务参考】\n${subLines.join("\n")}`);
  }

  if (ctx.turns.length >= 2) {
    const refLines: string[] = [];
    if (ctx.activeProjects && ctx.activeProjects.length > 0) {
      refLines.push(
        `可选项目：${ctx.activeProjects.slice(0, 12).map((p) => `${clipLedgerText(p.name, 32)} (id: ${p.id})`).join("、")}`,
      );
    }
    if (ctx.activeAgents && ctx.activeAgents.length > 0) {
      refLines.push(
        `可选伙伴：${ctx.activeAgents.slice(0, 12).map((a) => `${clipLedgerText(a.name, 24)}${a.roleTitle ? `/${clipLedgerText(a.roleTitle, 20)}` : ""} (id: ${a.id})`).join("、")}`,
      );
    }
    if (refLines.length > 0) {
      sections.push(`【空间项目与伙伴参考（仅在输出 scopeDrift 时选用）】\n${refLines.join("\n")}`);
    }
  }

  // Select turns with bounded token budget
  const allTurns = [...ctx.turns].sort((a, b) => a.at - b.at);
  const fullMode = Boolean(ctx.fullHistory || !ctx.existingLedger);
  let selectedTurns: OverviewCuratorTurnInput[];
  if (fullMode) {
    if (allTurns.length <= 7) {
      selectedTurns = allTurns;
    } else {
      selectedTurns = [allTurns[0]!, ...allTurns.slice(-6)];
    }
  } else {
    selectedTurns = allTurns.length <= 4 ? allTurns : allTurns.slice(-4);
  }

  const turnBlocks: string[] = ["【对话进展记录（按时间从旧到新）】"];
  selectedTurns.forEach((turn, idx) => {
    const isLatest = idx === selectedTurns.length - 1;
    const promptBudget = isLatest ? 1_000 : 450;
    const replyBudget = isLatest ? 4_400 : (fullMode ? 1_600 : 1_200);
    const label = turn.kind === "matter" ? "首轮任务" : `跟进 #${idx + 1}`;
    const isSplitPauseTurn = replyContainsScopeSplitAction(turn.assistantText);
    const lines = [
      `--- ${label} (taskId: ${turn.taskId})${isSplitPauseTurn ? " [系统注：该轮为伙伴提示偏离主线并建议另开新任务的分流暂停轮次]" : ""} ---`,
    ];
    if (turn.userPrompt?.trim()) {
      lines.push(`用户：${clipBlock(turn.userPrompt, promptBudget)}`);
    }
    if (turn.assistantText?.trim()) {
      lines.push(`回复：${clipBlock(turn.assistantText, replyBudget)}`);
    }
    turnBlocks.push(lines.join("\n"));
  });
  sections.push(turnBlocks.join("\n\n"));

  sections.push("请严格按照上述准则输出规整后的唯一 JSON 对象（不要加 ```json 围栏或多余文字）。");
  return sections.join("\n\n");
}

function extractBalancedJsonObject(raw: string): string | null {
  const start = raw.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "\"") {
        inString = false;
      }
      continue;
    }
    if (ch === "\"") {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return raw.slice(start, i + 1);
      }
    }
  }
  return null;
}

export function parseCuratedOverviewOutput(rawText: string): CuratedOverviewSnapshot | null {
  if (!rawText || !rawText.trim()) return null;
  const trimmed = rawText.trim();
  const candidates: string[] = [];

  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch?.[1]?.trim()) {
    candidates.push(fenceMatch[1].trim());
  }
  candidates.push(trimmed);
  const balanced = extractBalancedJsonObject(trimmed);
  if (balanced) candidates.push(balanced);

  let parsed: unknown = null;
  for (const cand of candidates) {
    try {
      parsed = JSON.parse(cand.replace(/,\s*([}\]])/g, "$1"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) break;
      parsed = null;
    } catch {
      // try next candidate
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;

  const hasKnownShape = (
    Array.isArray(obj.items)
    || Array.isArray(obj.deliverables)
    || typeof obj.goalSummary === "string"
    || obj.skip === true
  );
  if (!hasKnownShape) return null;

  const items: CuratedOverviewItemInput[] = [];
  if (Array.isArray(obj.items)) {
    for (const rawItem of obj.items.slice(0, MAX_CURATED_ITEMS)) {
      if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) continue;
      const entry = rawItem as Record<string, unknown>;
      const title = typeof entry.title === "string" ? clipLedgerText(entry.title, 80) : "";
      if (!title) continue;
      const id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim().slice(0, 80) : undefined;
      const status = typeof entry.status === "string" && VALID_ITEM_STATUS.has(entry.status as MatterLedgerItemStatus)
        ? (entry.status as MatterLedgerItemStatus)
        : "in_progress";
      const summary = typeof entry.summary === "string" && entry.summary.trim()
        ? clipLedgerText(entry.summary, 180)
        : undefined;
      const scopes = Array.isArray(entry.scopes)
        ? [...new Set(
            entry.scopes
              .filter((s): s is string => typeof s === "string")
              .map((s) => clipLedgerText(s, 32))
              .filter(Boolean),
          )].slice(0, 4)
        : undefined;
      const deliverableIds = Array.isArray(entry.deliverableIds)
        ? [...new Set(
            entry.deliverableIds
              .filter((x): x is string => typeof x === "string")
              .map((x) => x.trim().slice(0, 80))
              .filter(Boolean),
          )].slice(0, 8)
        : undefined;
      items.push({
        ...(id ? { id } : {}),
        title,
        status,
        ...(summary ? { summary } : {}),
        ...(scopes && scopes.length > 0 ? { scopes } : {}),
        ...(deliverableIds && deliverableIds.length > 0 ? { deliverableIds } : {}),
      });
    }
  }

  const deliverables: CuratedOverviewDeliverableInput[] = [];
  if (Array.isArray(obj.deliverables)) {
    for (const rawDel of obj.deliverables.slice(0, MAX_CURATED_DELIVERABLES)) {
      if (!rawDel || typeof rawDel !== "object" || Array.isArray(rawDel)) continue;
      const entry = rawDel as Record<string, unknown>;
      const label = typeof entry.label === "string" ? clipLedgerText(entry.label, 72) : "";
      if (!label) continue;
      const id = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim().slice(0, 80) : undefined;
      const href = sanitizeHref(entry.href);
      const kind = typeof entry.kind === "string" && VALID_DELIVERABLE_KIND.has(entry.kind as MatterLedgerDeliverableKind)
        ? (entry.kind as MatterLedgerDeliverableKind)
        : inferDeliverableKind(label, href);
      if (isRedundantLocalDeliverable({ id, kind, href })) continue;
      const status = typeof entry.status === "string" && VALID_DELIVERABLE_STATUS.has(entry.status as MatterLedgerDeliverableStatus)
        ? (entry.status as MatterLedgerDeliverableStatus)
        : (kind === "doc" || kind === "artifact" ? "ready" : kind === "mr" || kind === "pr" ? "open" : "unknown");
      const scope = typeof entry.scope === "string" && entry.scope.trim()
        ? clipLedgerText(entry.scope, 36)
        : undefined;
      const note = typeof entry.note === "string" && entry.note.trim()
        ? clipLedgerText(entry.note, 110)
        : undefined;
      const itemIds = Array.isArray(entry.itemIds)
        ? [...new Set(
            entry.itemIds
              .filter((x): x is string => typeof x === "string")
              .map((x) => x.trim().slice(0, 80))
              .filter(Boolean),
          )].slice(0, 8)
        : undefined;
      deliverables.push({
        ...(id ? { id } : {}),
        kind,
        label,
        ...(scope ? { scope } : {}),
        status,
        ...(href ? { href } : {}),
        ...(note ? { note } : {}),
        ...(itemIds && itemIds.length > 0 ? { itemIds } : {}),
      });
    }
  }

  const goalSummary = typeof obj.goalSummary === "string" && obj.goalSummary.trim()
    ? clipLedgerText(obj.goalSummary, 140)
    : undefined;
  const activeFocusItemId = obj.activeFocusItemId === null
    ? null
    : (typeof obj.activeFocusItemId === "string" && obj.activeFocusItemId.trim()
        ? obj.activeFocusItemId.trim().slice(0, 80)
        : undefined);
  const deltaSummary = typeof obj.deltaSummary === "string" && obj.deltaSummary.trim()
    ? clipLedgerText(obj.deltaSummary, 110)
    : undefined;
  const skip = obj.skip === true;

  let scopeDrift: CuratedScopeDriftInput | null | undefined;
  if (obj.scopeDrift === null) {
    scopeDrift = null;
  } else if (obj.scopeDrift && typeof obj.scopeDrift === "object" && !Array.isArray(obj.scopeDrift)) {
    const rawDrift = obj.scopeDrift as Record<string, unknown>;
    const suggestedTitle = typeof rawDrift.suggestedTitle === "string"
      ? clipLedgerText(rawDrift.suggestedTitle, 64)
      : (typeof rawDrift.title === "string" ? clipLedgerText(rawDrift.title, 64) : "");
    const reason = typeof rawDrift.reason === "string" ? clipLedgerText(rawDrift.reason, 160) : "";
    const rawBrief = typeof rawDrift.suggestedBrief === "string"
      ? rawDrift.suggestedBrief
      : (typeof rawDrift.brief === "string" ? rawDrift.brief : (typeof rawDrift.text === "string" ? rawDrift.text : ""));
    const suggestedBrief = rawBrief.replace(/\r\n?/g, "\n").trim().slice(0, 1_200);
    if (suggestedTitle && reason && suggestedBrief) {
      const driftItemIds = Array.isArray(rawDrift.itemIds)
        ? [...new Set(
            rawDrift.itemIds
              .filter((x): x is string => typeof x === "string")
              .map((x) => x.trim().slice(0, 80))
              .filter(Boolean),
          )].slice(0, 8)
        : undefined;
      const suggestedProjectId = typeof rawDrift.suggestedProjectId === "string" && rawDrift.suggestedProjectId.trim()
        ? rawDrift.suggestedProjectId.trim().slice(0, 120)
        : undefined;
      const suggestedAgentId = typeof rawDrift.suggestedAgentId === "string" && rawDrift.suggestedAgentId.trim()
        ? rawDrift.suggestedAgentId.trim().slice(0, 120)
        : undefined;
      scopeDrift = {
        suggestedTitle,
        reason,
        suggestedBrief,
        ...(driftItemIds && driftItemIds.length > 0 ? { itemIds: driftItemIds } : {}),
        ...(suggestedProjectId ? { suggestedProjectId } : {}),
        ...(suggestedAgentId ? { suggestedAgentId } : {}),
      };
    }
  }

  return {
    ...(skip ? { skip: true } : {}),
    ...(goalSummary ? { goalSummary } : {}),
    ...(activeFocusItemId !== undefined ? { activeFocusItemId } : {}),
    items,
    deliverables,
    ...(scopeDrift !== undefined ? { scopeDrift } : {}),
    ...(deltaSummary ? { deltaSummary } : {}),
  };
}

/**
 * Converge a Matter's working ledger to the Curator's clean snapshot while strictly preserving
 * explicit user-authored items/deliverables (`source === "user"`) and bidirectional links.
 */
export function applyCuratedOverviewSnapshot(
  existing: MatterWorkingLedger | undefined,
  snapshot: CuratedOverviewSnapshot,
  ctx: {
    sourceTaskId?: string;
    now?: number;
    curatorMeta?: Omit<MatterWorkingLedgerCuratorMeta, "curatedAt">;
    allowModifyUserLocked?: boolean;
  } = {},
): MatterWorkingLedger | undefined {
  const now = ctx.now ?? Date.now();
  const prevItems = existing?.items ?? [];
  const prevDeliverables = existing?.deliverables ?? [];
  const protectUserLocked = ctx.allowModifyUserLocked !== true;

  if (
    snapshot.skip
    && !existing
    && snapshot.items.length === 0
    && snapshot.deliverables.length === 0
    && !snapshot.goalSummary
  ) {
    return undefined;
  }

  // If no existing ledger and curator returned nothing meaningful, keep overview empty & uncluttered
  if (
    !existing
    && snapshot.items.length === 0
    && snapshot.deliverables.length === 0
    && !snapshot.goalSummary
  ) {
    return undefined;
  }

  const prevItemById = new Map(prevItems.map((it) => [it.id, it]));
  const prevDelById = new Map(prevDeliverables.map((d) => [d.id, d]));

  const findPrevItem = (cand: CuratedOverviewItemInput): MatterLedgerItem | undefined => {
    if (cand.id && prevItemById.has(cand.id)) return prevItemById.get(cand.id);
    const norm = normalizeMatchKey(cand.title);
    if (!norm) return undefined;
    return prevItems.find((it) => normalizeMatchKey(it.title) === norm);
  };

  const findPrevDeliverable = (cand: CuratedOverviewDeliverableInput): MatterLedgerDeliverable | undefined => {
    if (cand.id && prevDelById.has(cand.id)) return prevDelById.get(cand.id);
    const candKey = deliverableCanonicalKey(cand);
    if (candKey) {
      const hit = prevDeliverables.find((d) => deliverableCanonicalKey(d) === candKey);
      if (hit) return hit;
    }
    const norm = normalizeMatchKey(cand.label);
    return prevDeliverables.find((d) => normalizeMatchKey(d.label) === norm);
  };

  const itemIdAlias = new Map<string, string>();
  const delIdAlias = new Map<string, string>();

  // 1. Build converged deliverables (deduplicated)
  const deliverables: MatterLedgerDeliverable[] = [];
  const seenDelKeys = new Set<string>();
  const preservedUserDelIds = new Set<string>();

  for (const input of snapshot.deliverables) {
    const prev = findPrevDeliverable(input);
    const canonicalKey = deliverableCanonicalKey(input) ?? normalizeMatchKey(input.label);
    if (canonicalKey && seenDelKeys.has(canonicalKey)) {
      const existingDel = deliverables.find((d) => (deliverableCanonicalKey(d) ?? normalizeMatchKey(d.label)) === canonicalKey);
      if (existingDel && input.id) delIdAlias.set(input.id, existingDel.id);
      continue;
    }
    const id = prev?.id || input.id || makeStableId("del", canonicalKey || `${input.kind}:${input.label}`);
    if (input.id && input.id !== id) delIdAlias.set(input.id, id);
    if (canonicalKey) seenDelKeys.add(canonicalKey);

    const isUserLocked = protectUserLocked && prev?.source === "user";
    if (isUserLocked && prev) preservedUserDelIds.add(prev.id);

    deliverables.push({
      id,
      kind: isUserLocked && prev ? prev.kind : input.kind,
      label: isUserLocked && prev ? prev.label : clipLedgerText(input.label, 72),
      ...(input.scope || prev?.scope ? { scope: input.scope ?? prev?.scope } : {}),
      status: isUserLocked && prev ? prev.status : input.status,
      ...(input.href || prev?.href ? { href: input.href ?? prev?.href } : {}),
      ...(input.note || prev?.note ? { note: input.note ?? prev?.note } : {}),
      ...(input.itemIds?.length ? { itemIds: [...input.itemIds] } : {}),
      ...(prev?.sourceTaskId ? { sourceTaskId: prev.sourceTaskId } : ctx.sourceTaskId ? { sourceTaskId: ctx.sourceTaskId } : {}),
      ...(prev?.verifiedAt !== undefined ? { verifiedAt: prev.verifiedAt } : {}),
      updatedAt: now,
      source: isUserLocked ? "user" : "auto",
    });
    if (deliverables.length >= MAX_CURATED_DELIVERABLES) break;
  }

  // Ensure manually added user deliverables are never silently dropped during routine auto-curation
  if (protectUserLocked) {
    for (const prev of prevDeliverables) {
      if (prev.source !== "user" || preservedUserDelIds.has(prev.id)) continue;
      if (deliverables.some((d) => d.id === prev.id)) continue;
      deliverables.push({
        ...prev,
        ...(prev.itemIds ? { itemIds: [...prev.itemIds] } : {}),
      });
    }
  }

  // 2. Build converged items (deduplicated)
  const items: MatterLedgerItem[] = [];
  const seenItemTitles = new Set<string>();
  const preservedUserItemIds = new Set<string>();

  for (const input of snapshot.items) {
    const prev = findPrevItem(input);
    const normTitle = normalizeMatchKey(input.title);
    if (normTitle && seenItemTitles.has(normTitle)) {
      const dup = items.find((it) => normalizeMatchKey(it.title) === normTitle);
      if (dup && input.id) itemIdAlias.set(input.id, dup.id);
      continue;
    }
    const id = prev?.id || input.id || makeStableId("item", normTitle || input.title);
    if (input.id && input.id !== id) itemIdAlias.set(input.id, id);
    if (normTitle) seenItemTitles.add(normTitle);

    const isUserLocked = protectUserLocked && prev?.source === "user";
    if (isUserLocked && prev) preservedUserItemIds.add(prev.id);

    const changedSincePrev = !prev
      || prev.status !== input.status
      || prev.summary !== input.summary
      || prev.title !== input.title;

    items.push({
      id,
      title: isUserLocked && prev ? prev.title : clipLedgerText(input.title, 80),
      status: isUserLocked && prev ? prev.status : input.status,
      ...(input.summary ? { summary: input.summary } : (isUserLocked && prev?.summary ? { summary: prev.summary } : {})),
      ...(input.scopes?.length ? { scopes: [...input.scopes] } : {}),
      ...(input.deliverableIds?.length ? { deliverableIds: [...input.deliverableIds] } : {}),
      ...(changedSincePrev && ctx.sourceTaskId
        ? { sourceTaskId: ctx.sourceTaskId }
        : prev?.sourceTaskId
          ? { sourceTaskId: prev.sourceTaskId }
          : ctx.sourceTaskId
            ? { sourceTaskId: ctx.sourceTaskId }
            : {}),
      updatedAt: changedSincePrev ? now : (prev?.updatedAt ?? now),
      source: isUserLocked ? "user" : "auto",
    });
    if (items.length >= MAX_CURATED_ITEMS) break;
  }

  // Ensure manually added user items are never silently dropped during routine auto-curation
  if (protectUserLocked) {
    for (const prev of prevItems) {
      if (prev.source !== "user" || preservedUserItemIds.has(prev.id)) continue;
      if (items.some((it) => it.id === prev.id)) continue;
      items.push({
        ...prev,
        ...(prev.scopes ? { scopes: [...prev.scopes] } : {}),
        ...(prev.deliverableIds ? { deliverableIds: [...prev.deliverableIds] } : {}),
      });
    }
  }

  // 3. Sync bidirectional item <-> deliverable references cleanly
  const itemById = new Map(items.map((it) => [it.id, it]));
  const delById = new Map(deliverables.map((d) => [d.id, d]));

  for (const del of deliverables) {
    if (!del.itemIds?.length) continue;
    const valid = [...new Set(
      del.itemIds
        .map((id) => itemIdAlias.get(id) ?? id)
        .filter((id) => itemById.has(id)),
    )];
    del.itemIds = valid.length > 0 ? valid : undefined;
    for (const itemId of valid) {
      const item = itemById.get(itemId)!;
      if (!item.deliverableIds?.includes(del.id)) {
        item.deliverableIds = [...(item.deliverableIds ?? []), del.id];
      }
    }
  }
  for (const item of items) {
    if (!item.deliverableIds?.length) continue;
    const valid = [...new Set(
      item.deliverableIds
        .map((id) => delIdAlias.get(id) ?? id)
        .filter((id) => delById.has(id)),
    )];
    item.deliverableIds = valid.length > 0 ? valid : undefined;
    for (const delId of valid) {
      const del = delById.get(delId)!;
      if (!del.itemIds?.includes(item.id)) {
        del.itemIds = [...(del.itemIds ?? []), item.id];
      }
    }
  }

  // 4. Resolve active focus item
  let activeFocusItemId: string | undefined;
  if (snapshot.activeFocusItemId === null) {
    activeFocusItemId = undefined;
  } else if (typeof snapshot.activeFocusItemId === "string" && snapshot.activeFocusItemId.trim()) {
    const rawFocus = snapshot.activeFocusItemId.trim();
    const mapped = itemIdAlias.get(rawFocus)
      ?? (itemById.has(rawFocus)
        ? rawFocus
        : items.find((it) => normalizeMatchKey(it.title) === normalizeMatchKey(rawFocus))?.id);
    if (mapped) activeFocusItemId = mapped;
  }
  if (!activeFocusItemId) {
    const fallbackFocus = [...items]
      .reverse()
      .find((it) => it.status === "in_progress" || it.status === "partial" || it.status === "blocked");
    if (fallbackFocus) activeFocusItemId = fallbackFocus.id;
  }

  // 5. Preserve non-transient decisions & record turn delta if meaningful
  const decisions = (existing?.decisions ?? []).filter((d) => !isTransientProcessDecision(d));
  const turnDeltas: MatterLedgerTurnDelta[] = (existing?.turnDeltas ?? []).map((d) => ({
    ...d,
    touchedItemIds: [...d.touchedItemIds],
    touchedDeliverableIds: [...d.touchedDeliverableIds],
  }));

  if (ctx.sourceTaskId && snapshot.deltaSummary) {
    const idx = turnDeltas.findIndex((d) => d.taskId === ctx.sourceTaskId);
    const nextDelta: MatterLedgerTurnDelta = {
      taskId: ctx.sourceTaskId,
      at: now,
      summary: snapshot.deltaSummary,
      touchedItemIds: items.filter((it) => it.sourceTaskId === ctx.sourceTaskId).map((it) => it.id),
      touchedDeliverableIds: deliverables.filter((d) => d.sourceTaskId === ctx.sourceTaskId).map((d) => d.id),
      ...(activeFocusItemId ? { focusItemId: activeFocusItemId } : {}),
    };
    if (idx >= 0) {
      turnDeltas[idx] = nextDelta;
    } else {
      turnDeltas.push(nextDelta);
      if (turnDeltas.length > MAX_TURN_DELTAS) {
        turnDeltas.splice(0, turnDeltas.length - MAX_TURN_DELTAS);
      }
    }
  }

  const goalSummary = snapshot.goalSummary ?? existing?.goalSummary;
  const dismissedDriftIds = existing?.dismissedDriftIds ? [...existing.dismissedDriftIds].slice(-12) : [];

  let scopeDrift: MatterScopeDriftSuggestion | undefined;
  if (snapshot.scopeDrift === null) {
    scopeDrift = undefined;
  } else if (snapshot.scopeDrift) {
    const driftKey = normalizeMatchKey(snapshot.scopeDrift.suggestedTitle) || snapshot.scopeDrift.suggestedTitle;
    const driftId = makeStableId("drift", driftKey);
    const isDismissed = dismissedDriftIds.includes(driftId);
    if (!isDismissed) {
      const mappedDriftItemIds = (snapshot.scopeDrift.itemIds ?? [])
        .map((id) => itemIdAlias.get(id) ?? id)
        .filter((id) => itemById.has(id));
      const dedupedItemIds = [...new Set(mappedDriftItemIds)];
      scopeDrift = {
        id: driftId,
        suggestedTitle: clipLedgerText(snapshot.scopeDrift.suggestedTitle, 64),
        reason: clipLedgerText(snapshot.scopeDrift.reason, 160),
        suggestedBrief: snapshot.scopeDrift.suggestedBrief.replace(/\r\n?/g, "\n").trim().slice(0, 1_200),
        ...(dedupedItemIds.length > 0 ? { itemIds: dedupedItemIds } : {}),
        ...(snapshot.scopeDrift.suggestedProjectId ? { suggestedProjectId: snapshot.scopeDrift.suggestedProjectId } : {}),
        ...(snapshot.scopeDrift.suggestedAgentId ? { suggestedAgentId: snapshot.scopeDrift.suggestedAgentId } : {}),
        ...(ctx.sourceTaskId ? { sourceTaskId: ctx.sourceTaskId } : {}),
        detectedAt: existing?.scopeDrift?.id === driftId ? existing.scopeDrift.detectedAt : now,
      };
    }
  } else if (existing?.scopeDrift && !dismissedDriftIds.includes(existing.scopeDrift.id)) {
    const prevDrift = existing.scopeDrift;
    if (prevDrift.itemIds?.length) {
      const remaining = prevDrift.itemIds
        .map((id) => itemIdAlias.get(id) ?? id)
        .filter((id) => itemById.has(id));
      if (remaining.length > 0) {
        scopeDrift = { ...prevDrift, itemIds: [...new Set(remaining)] };
      }
    } else {
      scopeDrift = { ...prevDrift };
    }
  }

  const curatedBy: MatterWorkingLedgerCuratorMeta = {
    ...(ctx.curatorMeta?.providerId ? { providerId: ctx.curatorMeta.providerId } : {}),
    ...(ctx.curatorMeta?.providerName ? { providerName: ctx.curatorMeta.providerName } : {}),
    ...(ctx.curatorMeta?.model ? { model: ctx.curatorMeta.model } : {}),
    curatedAt: now,
  };

  return {
    version: (existing?.version || 0) + 1,
    ...(activeFocusItemId ? { activeFocusItemId } : {}),
    ...(goalSummary ? { goalSummary } : {}),
    items,
    deliverables,
    decisions,
    turnDeltas,
    ...(scopeDrift ? { scopeDrift } : {}),
    ...(dismissedDriftIds.length > 0 ? { dismissedDriftIds } : {}),
    ...(existing?.executionTrack ? { executionTrack: existing.executionTrack } : {}),
    curatedBy,
    updatedAt: now,
  };
}

export async function curateMatterOverviewWithCompleter(
  completeText: OverviewCuratorCompleter,
  ctx: OverviewCuratorContext,
  opts: {
    sourceTaskId?: string;
    now?: number;
    signal?: AbortSignal;
    curatorMeta?: Omit<MatterWorkingLedgerCuratorMeta, "curatedAt">;
  } = {},
): Promise<{
  ok: boolean;
  ledger: MatterWorkingLedger | undefined;
  skipped?: boolean;
}> {
  const userPrompt = buildOverviewCuratorUserPrompt(ctx);
  const raw = await completeText(OVERVIEW_CURATOR_SYSTEM_PROMPT, userPrompt, opts.signal);
  if (!raw || !raw.trim()) {
    return { ok: false, ledger: ctx.existingLedger };
  }
  const parsed = parseCuratedOverviewOutput(raw);
  if (!parsed) {
    return { ok: false, ledger: ctx.existingLedger };
  }
  const converged = applyCuratedOverviewSnapshot(ctx.existingLedger, parsed, {
    sourceTaskId: opts.sourceTaskId,
    now: opts.now,
    curatorMeta: opts.curatorMeta,
    allowModifyUserLocked: ctx.allowModifyUserLocked,
  });
  return {
    ok: true,
    ledger: converged,
    ...(parsed.skip ? { skipped: true } : {}),
  };
}
