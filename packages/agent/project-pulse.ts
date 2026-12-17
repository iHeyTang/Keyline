import {
  boundText,
  type MatterSummary,
  type TaskProject,
  type WikiActorType,
  type WikiRevisionRecord,
} from "./protocol.ts";
import type { ProjectWikiVersionStore } from "./project-wiki-versions.ts";

export interface WikiDriftItem {
  relativePath: string;
  readSeq: number;
  latestSeq: number;
  actorType?: WikiActorType;
  matterId?: string;
  reason?: string;
}

function formatActorShort(actorType?: WikiActorType): string {
  switch (actorType) {
    case "user": return "用户";
    case "agent": return "伙伴";
    case "curator": return "自动维护";
    case "signal_flow": return "连线流";
    case "external": return "外部编辑";
    case "sync": return "设备同步";
    case "rollback": return "版本回滚";
    case "gardening": return "资料整理";
    default: return "系统";
  }
}

function formatDispositionShort(disposition?: string): string {
  if (disposition === "needs_action") return "待拍板";
  if (disposition === "waiting") return "等待中";
  if (disposition === "in_progress") return "进行中";
  return "活跃";
}

function compactAge(ms: number, now: number): string {
  const diffSec = Math.max(0, Math.floor((now - ms) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}小时前`;
  return `${Math.floor(diffSec / 86400)}天前`;
}

/**
 * Builds a concise, per-turn Project Live Pulse block (< ~420 chars) injected into `turnContext`
 * (NEVER into session-level `developerInstructions`, keeping prompt caches byte-stable).
 * Gives parallel tasks ambient awareness of sibling in-flight work and recent Library changes.
 */
export function buildProjectLivePulseHint(params: {
  project: Pick<TaskProject, "id" | "name">;
  currentRootTaskId?: string;
  siblingMatters: readonly MatterSummary[];
  recentRevisions: readonly WikiRevisionRecord[];
  resolveAgentName?: (agentId?: string) => string | undefined;
  now?: number;
}): string | undefined {
  const now = params.now ?? Date.now();
  const activeSiblings = params.siblingMatters
    .filter((m) => {
      if (params.currentRootTaskId && m.task.id === params.currentRootTaskId) return false;
      const disp = m.disposition ?? "in_progress";
      return disp === "in_progress" || disp === "needs_action" || disp === "waiting";
    })
    .slice(0, 4);

  const recentRevs = params.recentRevisions
    .filter((r) => !(params.currentRootTaskId && r.matterId === params.currentRootTaskId))
    .slice(0, 4);

  if (activeSiblings.length === 0 && recentRevs.length === 0) {
    return undefined;
  }

  const lines: string[] = [`【项目实时脉搏 · ${params.project.name}（同项目并行态势参考，避免方案撞车）】`];
  if (activeSiblings.length > 0) {
    lines.push("同项目当前活跃任务：");
    for (const m of activeSiblings) {
      const owner = params.resolveAgentName?.(m.task.ownerAgentId ?? m.task.assigneeAgentId) ?? "";
      const ownerPart = owner ? ` · ${owner}` : "";
      const summary = m.bossSummary?.trim() ? ` — ${boundText(m.bossSummary.replace(/\s+/g, " ").trim(), 48)}` : "";
      lines.push(`- 《${boundText(m.task.title, 36)}》[${formatDispositionShort(m.disposition)}${ownerPart}]${summary}`);
    }
  }
  if (recentRevs.length > 0) {
    lines.push("资料库近期修订：");
    for (const rev of recentRevs) {
      const paths = rev.changes.map((c) => c.relativePath).slice(0, 2).join(", ");
      const reason = rev.reason?.trim() ? ` — ${boundText(rev.reason.replace(/\s+/g, " ").trim(), 52)}` : "";
      lines.push(`- v${rev.seq} (${compactAge(rev.createdAt, now)} · ${formatActorShort(rev.actorType)}): ${paths}${reason}`);
    }
  }

  return boundText(lines.join("\n"), 900);
}

/**
 * Checks whether any Project Library files previously read by this Matter have advanced
 * due to another task/user/external edit, returning a targeted per-turn drift warning.
 */
export function detectStaleWikiDrifts(params: {
  versionStore: ProjectWikiVersionStore;
  rootTaskId: string;
  projectId: string;
  orgWorkspaceDir?: string;
  project?: TaskProject;
}): WikiDriftItem[] {
  const watermarks = params.versionStore.listTaskWikiWatermarks(params.rootTaskId, params.projectId);
  if (watermarks.length === 0) return [];

  if (params.orgWorkspaceDir && params.project) {
    try {
      params.versionStore.ensureExternalBaseline(
        params.orgWorkspaceDir,
        params.project,
        watermarks.map((w) => w.relativePath),
      );
    } catch {
      // Non-fatal
    }
  }

  const drifts: WikiDriftItem[] = [];
  for (const wm of watermarks) {
    const head = params.versionStore.getFileHead(params.projectId, wm.relativePath);
    if (!head || head.latestSeq <= wm.readSeq) continue;
    const latestRev = params.versionStore.getRevision(params.projectId, head.latestSeq);
    if (latestRev?.matterId && latestRev.matterId === params.rootTaskId) {
      continue;
    }
    drifts.push({
      relativePath: wm.relativePath,
      readSeq: wm.readSeq,
      latestSeq: head.latestSeq,
      actorType: latestRev?.actorType,
      matterId: latestRev?.matterId,
      reason: latestRev?.reason,
    });
  }
  return drifts;
}

export function formatStaleWikiDriftWarning(drifts: readonly WikiDriftItem[]): string | undefined {
  if (drifts.length === 0) return undefined;
  const lines: string[] = [
    "【⚠️ 项目资料库版本漂移提醒】你此前读取的以下资料库文档刚被其他任务或用户更新，继续决策/改动前建议先调用 `project_wiki_history(action: \"diff\", relativePath, fromRevision)` 核对最新变更：",
  ];
  for (const d of drifts.slice(0, 6)) {
    const actor = formatActorShort(d.actorType);
    const reason = d.reason?.trim() ? `（${boundText(d.reason.trim(), 70)}）` : "";
    const matterPart = d.matterId ? ` [来源任务: ${d.matterId}]` : "";
    lines.push(`- \`${d.relativePath}\`：v${d.readSeq} → v${d.latestSeq}（${actor}${matterPart}）${reason}`);
  }
  return lines.join("\n");
}
