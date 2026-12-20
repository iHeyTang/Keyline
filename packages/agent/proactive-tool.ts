import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { MICRO_TOOL_PACKAGES_DIR_NAME, MICRO_TOOL_SOURCES_DIR_NAME, testMicroToolDraft } from "./micro-tool-runner.ts";
import type { AgentStore } from "./store.ts";
import type { VibeMicroToolDraft } from "./protocol.ts";
import { detectMicroToolUiMode } from "./vibe-tool-builder.ts";
import { localToolCode, localToolKind, localToolSpec } from "./proactive-tool-templates.ts";

interface Services {
  draft: (brief: string, titleHint: string) => unknown;
  publish: (input: Record<string, unknown>) => unknown;
}

interface Trial {
  orgId: string;
  draft: VibeMicroToolDraft;
  expires: number;
  receipt?: string;
}

const trials = new WeakMap<AgentStore, Map<string, Trial>>();
const normalize = (s: string) => s.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function usableDraft(d: VibeMicroToolDraft): boolean {
  if (!d?.usedAi || typeof d.code !== "string" || d.code.length > 120_000 || !d.code.includes("export default")
    || detectMicroToolUiMode(d.code) !== "schema" || !Array.isArray(d.permissions) || d.permissions.length
    || typeof d.description !== "string" || d.description.length > 280
    || !record(d.inputSchema) || !record(d.inputSchema.properties)) return false;
  const fields = Object.entries(d.inputSchema.properties);
  const required = d.inputSchema.required ?? [];
  return fields.length > 0 && fields.length <= 10
    && fields.every(([name, spec]) => name.trim().length > 0 && name.length <= 70
      && !Object.hasOwn(Object.prototype, name) && record(spec)
      && typeof spec.type === "string" && ["string", "integer", "number", "boolean"].includes(spec.type)
      && (spec.maxLength == null || (typeof spec.maxLength === "number" && Number.isInteger(spec.maxLength) && spec.maxLength > 0))
      && (spec.enum == null || (spec.type === "string" && Array.isArray(spec.enum)
        && spec.enum.length <= 50 && spec.enum.every(item => typeof item === "string"))))
    && Array.isArray(required) && required.every(name => fields.some(([key]) => key === name));
}

async function test(draft: VibeMicroToolDraft, sample: unknown, en: boolean) {
  if (!record(sample) || JSON.stringify(sample).length > 64_000) {
    throw Error(en ? "Use a shorter sample." : "请使用更短的样例。");
  }
  // Deliberately omit the real workspace bridge, project and credentials.
  const result = await testMicroToolDraft({
    slug: draft.slug, title: draft.title, description: draft.description, code: draft.code,
    inputSchema: draft.inputSchema, permissions: [], input: sample, timeoutMs: 5_000,
  });
  const value = result.output;
  if (result.a2ui || result.clipboardText || result.artifacts.length || value == null ||
    (typeof value === "string" && !value.trim()) || (record(value) && ("__a2ui" in value || value.error || value.ok === false))
    || JSON.stringify(value).length > 64_000) {
    throw Error(en ? "Expected a short text or data result. Adjust your request and retry."
      : "未得到可核对的简短文本或数据结果，请调整需求后重新试运行。");
  }
  return value;
}

/** The renderer never supplies code or permissions. Model output stays in memory,
 * and only the exact instance successfully tried can be saved. */
export async function handleProactiveTool(store: AgentStore, args: Record<string, unknown>, services: Services) {
  const en = args.locale === "en-US";
  const checkScope = () => {
    if (!args.orgId || store.workspace.getActiveOrganizationId() !== args.orgId) {
      throw Error(en ? "Return to the original workspace." : "工作区已变化，请切回原工作区。");
    }
  };
  checkScope();
  const orgId = args.orgId as string;
  const cache = trials.get(store) ?? new Map<string, Trial>();
  trials.set(store, cache);
  for (const [key, item] of cache) if (item.expires <= Date.now()) cache.delete(key);
  const title = typeof args.title === "string" ? args.title.trim() : "";
  const checkTitle = () => {
    if (!title || title.length > 64 || /[\r\n\0]/.test(title)) {
      throw Error(en ? "Choose a title up to 64 characters." : "请填写 64 字以内的工具名称。");
    }
    const existing = store.workspace.listTools().find(t => normalize(t.title) === normalize(title));
    return existing ? { existingId: existing.id, enabled: existing.enabled } : undefined;
  };
  if (args.action === "draft") {
    const existing = checkTitle();
    if (existing) return existing;
    if (typeof args.brief !== "string" || !args.brief.trim() || args.brief.length > 2000) {
      throw Error(en ? "Describe your tool in up to 2,000 characters." : "请用 2,000 字以内描述处理规则。");
    }
    const brief = args.brief.trim() + "\n仅制作本地纯函数工具。提供简单表单，输入项为文本、布尔值或数字。不可申请权限、访问网络或文件、调用宿主、导入模块或写入存储。只返回简短文本或数据。不要将样例中的私人数据硬编码为默认值。";
    const draft = await services.draft(brief, title) as VibeMicroToolDraft;
    checkScope();
    if (!usableDraft(draft)) {
      throw Error(en ? "No suitable local draft was generated. Try a simpler rule without file or network access."
        : "未能生成可试用的本地工具，请改为无需访问文件或网络的简单规则后重试。");
    }
    while (cache.size >= 12) cache.delete(cache.keys().next().value!);
    const draftId = randomUUID();
    cache.set(draftId, { orgId, draft, expires: Date.now() + 30 * 60_000 });
    return { draftId, description: draft.description, inputSchema: draft.inputSchema };
  }

  const draftId = typeof args.draftId === "string" ? args.draftId : "";
  const trial = cache.get(draftId);
  const stale = () => Error(en ? "Draft changed or expired. Regenerate and test again." : "草稿已变化或过期，请重新生成并试运行。");
  if (args.action === "test") {
    if (!trial || trial.orgId !== orgId) throw stale();
    trial.receipt = undefined;
    const output = await test(trial.draft, args.input, en);
    checkScope();
    if (cache.get(draftId) !== trial) throw stale();
    trial.receipt = randomUUID();
    return { output, receipt: trial.receipt };
  }

  if (args.action !== "save" || args.confirmed !== true) throw Error(en ? "Confirmation required." : "请确认后再保存。");
  const existing = checkTitle();
  if (existing) return existing;
  let draft: VibeMicroToolDraft;
  if (draftId) {
    if (!trial || orgId !== trial.orgId || !trial.receipt || args.receipt !== trial.receipt) throw stale();
    draft = trial.draft;
  } else {
    const kind = localToolKind(args.kind === "calculator" ? "calculator" : "tool", String(args.slug));
    if (!kind) throw stale();
    draft = { ...localToolSpec(kind, en), slug: kind, permissions: [], usedAi: false, code: localToolCode(kind, en) };
    const output = await test(draft, args.input, en);
    if (!isDeepStrictEqual(output, args.preview)) {
      throw Error(en ? "Results changed. Check the sample again." : "试运行结果与预览不符，请重新核对样例。");
    }
  }
  checkScope();
  const conflict = checkTitle();
  if (conflict) return conflict;
  // Never trust a suggested slug. A fresh name avoids collisions with unpublished
  // projects on disk as well as entries already registered in this workspace.
  const slug = "personal-" + randomUUID();
  if (store.workspace.findTool(slug) || [MICRO_TOOL_PACKAGES_DIR_NAME, MICRO_TOOL_SOURCES_DIR_NAME]
    .some(dir => lstatSync(join(store.dataDir, dir, slug), { throwIfNoEntry: false }))) {
    throw Error(en ? "A local tool already exists. Try again." : "本机已有此工具，请重试。");
  }
  const saved = await services.publish({ slug, title, description: draft.description,
    code: draft.code, inputSchema: draft.inputSchema, permissions: [], showInLauncher: true });
  if (trial) cache.delete(draftId);
  return saved;
}
