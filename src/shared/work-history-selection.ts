import { silenceSuggestions } from "./suggestion-intent.ts";
import { fileParts } from "../../packages/agent/work-history-names.ts";
import type { WorkMaterial, WorkTask } from "../../packages/agent/work-history-types.ts";
import type { MaterialItem } from "./tool-materials.ts";

export type WorkRelation = {
  kind: "duplicate" | "revision" | "batch" | "supplement" | "both";
  oldId?: string;
  batch?: string;
};

export interface WorkSelection {
  relations: WorkRelation[];
  incoming: Set<string>;
  reused: Set<string>;
}

const revised = /重新(?:报|算|计算)|重算|重报|修订|修改后|更新(?:了|版)|改了|替换|上(?:一)?版|新(?:的)?版|revis(?:ion|ed)|replace|recalculate|updated?\b/iu;
const separatePeriod = /本月|这个月|下个月|本周|这周|新一(?:期|批)|新批次|环比|同比|next (?:month|week|batch)|new batch|this month/iu;
const normalize = (value: string) => value.normalize("NFKC").toLowerCase().trim();
const compact = (value: string) => value.replace(/[-_.\s()]+/g, "");

// File identity, time series and revisions describe different relationships.
// Names only suggest a relation if the question or revision/period also agrees.
// Never assume a revision number is newer just because a file arrived later.
export function suggestRelation(
  item: MaterialItem, hash: string | undefined, history: readonly WorkMaterial[], question: string,
): WorkRelation {
  const same = history.find(old => (item.artifactId && item.artifactId === old.id) || (hash && hash === old.hash));
  if (same) return { kind: "duplicate", oldId: same.id };
  const next = fileParts(item.name);
  const candidates: WorkRelation[] = [];
  for (const old of history) {
    const prev = fileParts(old.name);
    const sameName = next.base && next.base === prev.base;
    const sameSeries = next.series && next.series === prev.series;
    const key = old.keys?.some(k => {
      const token = compact(normalize(k));
      return token.length >= 2 && next.base.includes(token);
    });
    if (!sameName && !sameSeries && !key) continue;
    const batch = item.batch ?? next.period;
    const version = (stem: string) => Number(stem.match(/(?:v(?:ersion)?|rev(?:ision)?)\s*(\d+)$/i)?.[1]);
    if (version(next.stem) < version(prev.stem)) {
      candidates.push({ kind: "both", oldId: old.id });
    } else if ((batch && batch !== (old.batch ?? prev.period)) || (separatePeriod.test(question) && !next.revised)) {
      candidates.push({ kind: "batch", oldId: old.id, batch });
    } else if ((next.revised && next.stem !== prev.stem) || revised.test(question)) {
      candidates.push({ kind: "revision", oldId: old.id });
    } else if (sameName || key) {
      candidates.push({ kind: "both", oldId: old.id });
    }
  }
  return candidates.length === 1 ? candidates[0] : { kind: "supplement" };
}

export function initialWorkSelection(
  items: readonly MaterialItem[], hashes: ReadonlyMap<string, string>,
  originals: readonly WorkMaterial[], question: string, reuse: boolean,
): WorkSelection {
  const relations = items.map(item => suggestRelation(item, hashes.get(item.id), originals, question));
  // Multiple contenders for one earlier file require an explicit user choice.
  for (const relation of relations) {
    if (relation.oldId && relations.some(r => r !== relation && r.oldId === relation.oldId)) {
      relation.kind = "both";
    }
  }
  return {
    relations,
    incoming: new Set(items.map(item => item.id)),
    reused: new Set(reuse ? originals.filter(m => !m.missing).map(m => m.id) : []),
  };
}

export function replacedWorkIds(items: readonly MaterialItem[], selection: WorkSelection) {
  const replaced = new Set<string>();
  selection.relations.forEach(({kind, oldId}, index) => {
    if (oldId && kind !== "both" && kind !== "supplement" && selection.incoming.has(items[index].id)) replaced.add(oldId);
  });
  return replaced;
}

export function selectedWorkItems(
  items: readonly MaterialItem[], available: readonly WorkMaterial[], selection: WorkSelection,
): MaterialItem[] {
  const replaced = replacedWorkIds(items, selection);
  const incoming = items.flatMap((item, i) => {
    if (!selection.incoming.has(item.id)) return [];
    const {kind, oldId, batch} = selection.relations[i];
    const result: MaterialItem = { ...item };
    // A previous version link never instructs storage to overwrite its bytes.
    if (kind === "revision" || kind === "batch") result.previousId = oldId;
    else delete result.previousId;
    if (kind === "batch") result.batch = batch ?? item.batch ?? item.name;
    return [result];
  });
  const known = new Set(incoming.map(i => i.artifactId));
  const reused = available.flatMap((m): MaterialItem[] => {
    if (!selection.reused.has(m.id) || m.missing || replaced.has(m.id) || known.has(m.id)) return [];
    known.add(m.id);
    return [{ id: "history:" + m.id, artifactId: m.id, name: m.name, type: m.mimeType,
      size: m.size, ...(m.keys?.length ? {keys:m.keys} : {}), ...(m.batch ? {batch:m.batch} : {}) }];
  });
  return [...reused, ...incoming];
}

export function eligibleWorkTasks(
  candidates: readonly WorkTask[], orgId: string, projectId?: string, excludeTaskId?: string,
) {
  return candidates.filter(c => c.orgId === orgId && c.id !== excludeTaskId && (!projectId || c.projectId === projectId));
}

export function autoHistoryRequested(question: string, itemCount: number) {
  const query = question.normalize("NFKC").trim();
  if (silenceSuggestions(query) || /^(?:新建任务|新任务|另起|重新开始|new task\b)|(?:不要|不用|不必|无需|不需要|别)(?:再)?(?:沿用|继续|接着|参考|引用|关联|(?:看|用|管|按|拿|找|查|翻|调取)?(?:历史|旧的?|上次|上回|之前|过去|原来))|(?:只看|只用|仅用|仅看)(?:这次|本次|当前|这份)|\b(?:ignore|skip|without|don't use|do not use) (?:the )?(?:history|previous|last|earlier)\b/i.test(query)) return false;
  return itemCount > 0 || /上(?:次|回|周|月|一?版)|之前|接着|继续|重新|原任务|再算|修改版|同上|跟进|last (?:time|week|month)|previous|continue|recalculate|resume\b/i.test(query);
}

// The preview is a bounded, plain-text comparison. Never mount pasted HTML,
// rerun a tool, or treat an extracted preview as the original attachment.
export function previewChanges(before: string, after: string) {
  const split = (s: string) => s.slice(0, 36_000).replace(/\r\n?/g, "\n").split("\n", 400);
  const a = split(before), b = split(after);
  const counts = Array.from({length: a.length + 1}, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      counts[i][j] = a[i] === b[j] ? counts[i + 1][j + 1] + 1 : Math.max(counts[i + 1][j], counts[i][j + 1]);
    }
  }
  const rows: { side: "+" | "-" | " "; text: string }[] = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      rows.push({side: " ", text: a[i++]}); j++;
    } else if (i < a.length && (j === b.length || counts[i + 1][j] >= counts[i][j + 1])) {
      rows.push({side: "-", text: a[i++]});
    } else {
      rows.push({side: "+", text: b[j++]});
    }
  }
  return rows;
}
