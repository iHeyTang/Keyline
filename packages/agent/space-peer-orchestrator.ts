import { randomUUID } from "node:crypto";
import type {
  SpacePeerCaptureResult,
  SpacePeerExecResult,
  SpacePeerNodeSummary,
  SpacePeerQueuedJob,
  TaskTargetNodeSpec,
} from "./protocol.ts";
import type { AgentStore } from "./store.ts";

export interface SpaceNodeMatchResult {
  matched: boolean;
  isLocal: boolean;
  node?: SpacePeerNodeSummary;
  reason?: string;
}

function normalizeOs(raw?: string): string {
  const s = (raw ?? "").trim().toLowerCase();
  if (s === "macos" || s === "mac" || s === "osx") return "darwin";
  if (s === "windows" || s === "win") return "win32";
  return s;
}

export function nodeSatisfiesCondition(
  node: SpacePeerNodeSummary,
  condition: TaskTargetNodeSpec,
  opts?: { requireOnline?: boolean },
): boolean {
  if (condition.nodeId?.trim() && node.deviceId !== condition.nodeId.trim()) {
    return false;
  }
  if (opts?.requireOnline !== false && !node.online) {
    return false;
  }
  if (!node.isCurrentDevice) {
    if (condition.requireRemoteExec !== false && !node.allowRemoteExec) {
      return false;
    }
    if (!node.hasLocalCwd) {
      return false;
    }
  }
  if (condition.os && normalizeOs(node.os) !== normalizeOs(condition.os)) {
    return false;
  }
  if (condition.arch && (node.arch ?? "").toLowerCase() !== condition.arch.toLowerCase()) {
    return false;
  }
  if (condition.toolchains?.length) {
    const have = new Set((node.toolchains ?? []).map((t) => t.trim().toLowerCase()));
    for (const req of condition.toolchains) {
      const clean = req.trim().toLowerCase();
      if (clean && !have.has(clean)) return false;
    }
  }
  return true;
}

/**
 * Deterministic matcher for Phase 3 task step & workflow targetNode specifications.
 * Prefers local node when local satisfies the spec and no specific remote nodeId is pinned;
 * otherwise picks the highest-priority online remote peer with allowRemoteExec=true.
 */
export function matchSpacePeerNode(
  spec: TaskTargetNodeSpec,
  localNode: SpacePeerNodeSummary | undefined,
  peerNodes: readonly SpacePeerNodeSummary[],
): SpaceNodeMatchResult {
  if (localNode && nodeSatisfiesCondition(localNode, spec, { requireOnline: false })) {
    return { matched: true, isLocal: true, node: localNode };
  }
  const remotes = peerNodes
    .filter((n) => !n.isCurrentDevice && nodeSatisfiesCondition(n, spec, { requireOnline: true }))
    .sort((a, b) => (
      Number(Boolean(b.allowRemoteExec)) - Number(Boolean(a.allowRemoteExec))
      || (a.activePeerCalls ?? 0) - (b.activePeerCalls ?? 0)
      || a.deviceName.localeCompare(b.deviceName, "en")
    ));
  if (remotes[0]) {
    return { matched: true, isLocal: false, node: remotes[0] };
  }
  const offlineCandidates = peerNodes.filter(
    (n) => !n.isCurrentDevice && nodeSatisfiesCondition(n, spec, { requireOnline: false }),
  );
  if (offlineCandidates.length > 0) {
    return {
      matched: false,
      isLocal: false,
      reason: `满足条件的目标节点当前离线（候选：${offlineCandidates.map((n) => n.deviceName).join("、")}）。`,
    };
  }
  return {
    matched: false,
    isLocal: false,
    reason: "当前空间暂无满足条件且已开启远程协同授权的在线节点。",
  };
}

export function formatTaskTargetNodeDirective(
  spec: TaskTargetNodeSpec,
  match: SpaceNodeMatchResult,
): string {
  const parts: string[] = [];
  if (spec.nodeId) parts.push(`nodeId=${spec.nodeId}`);
  if (spec.os) parts.push(`os=${spec.os}`);
  if (spec.arch) parts.push(`arch=${spec.arch}`);
  if (spec.toolchains?.length) parts.push(`toolchains=[${spec.toolchains.join(", ")}]`);
  const condText = parts.join(" · ") || "同空间对等节点";
  if (match.matched && match.isLocal) {
    return `【目标节点路由】本步骤条件（${condText}）已匹配当前本机节点，直接在本地完成执行与验证。`;
  }
  if (match.matched && match.node) {
    return `【目标节点路由】本步骤条件（${condText}）已匹配同空间在线节点「${match.node.deviceName}」（nodeId: \`${match.node.deviceId}\`，${match.node.os ?? "unknown"}/${match.node.arch ?? "unknown"}）。请通过 \`space_node_exec\` / \`space_node_read\` / \`space_node_capture\` 调度该节点执行并汇总回执。`;
  }
  return `【目标节点路由】本步骤条件（${condText}）当前无在线匹配节点（${match.reason ?? "目标离线"}）。${spec.queueIfOffline !== false ? "可调用 `space_node_exec(..., queueIfOffline: true)` 将命令排入离线待执行队列，待目标设备上线后自动续跑并唤醒当前任务。" : "请提示用户上线目标设备后重试。"}`;
}

export interface SpacePeerQueueManagerDeps {
  store: AgentStore;
  listSpacePeerNodes: (spaceKey: string) => SpacePeerNodeSummary[];
  dispatchToPeer: (params: {
    targetDeviceId: string;
    spaceKey: string;
    method: string;
    payload: Record<string, unknown>;
  }) => Promise<Record<string, unknown>>;
  onJobSettled?: (job: SpacePeerQueuedJob) => Promise<void> | void;
  onQueueChanged?: () => void;
}

/**
 * Phase 3 offline-node pending job queue & presence-driven auto-resume engine.
 */
export class SpacePeerQueueManager {
  private readonly deps: SpacePeerQueueManagerDeps;
  private readonly inFlightJobIds = new Set<string>();
  private draining = false;
  private drainPending = false;
  private stopped = false;
  private sweepTimer?: ReturnType<typeof setInterval>;
  private drainImmediate?: ReturnType<typeof setImmediate>;

  constructor(deps: SpacePeerQueueManagerDeps) {
    this.deps = deps;
  }

  startPeriodicSweep(intervalMs = 60_000): void {
    this.stopped = false;
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      if (this.stopped) return;
      void this.drainReadyJobs().catch(() => {});
    }, Math.max(5_000, intervalMs));
    this.sweepTimer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    if (this.drainImmediate) {
      clearImmediate(this.drainImmediate);
      this.drainImmediate = undefined;
    }
    this.drainPending = false;
  }

  enqueue(input: Parameters<AgentStore["workspace"]["enqueueSpacePeerJob"]>[0]): {
    job: SpacePeerQueuedJob;
    deduplicated: boolean;
  } {
    const res = this.deps.store.workspace.enqueueSpacePeerJob(input);
    this.deps.onQueueChanged?.();
    return res;
  }

  cancel(jobId: string, reason?: string): SpacePeerQueuedJob | undefined {
    const job = this.deps.store.workspace.cancelSpacePeerJob(jobId, reason);
    this.deps.onQueueChanged?.();
    return job;
  }

  list(opts?: Parameters<AgentStore["workspace"]["listSpacePeerJobs"]>[0]): SpacePeerQueuedJob[] {
    this.deps.store.workspace.expireStaleSpacePeerJobs();
    return this.deps.store.workspace.listSpacePeerJobs(opts);
  }

  /**
   * Scans all queued jobs and automatically dispatches any whose target node
   * (or targetCondition) now matches an online, authorized peer in the same space.
   */
  async drainReadyJobs(): Promise<{ dispatched: number; completed: number; failed: number }> {
    if (this.stopped) {
      return { dispatched: 0, completed: 0, failed: 0 };
    }
    if (this.draining) {
      this.drainPending = true;
      return { dispatched: 0, completed: 0, failed: 0 };
    }
    this.draining = true;
    let dispatched = 0;
    let completed = 0;
    let failed = 0;
    try {
      this.deps.store.workspace.expireStaleSpacePeerJobs();
      const queued = this.deps.store.workspace.listSpacePeerJobs({ statuses: ["queued"], limit: 50 });
      for (const job of queued) {
        if (this.stopped) break;
        if (this.inFlightJobIds.has(job.id)) continue;
        const peers = this.deps.listSpacePeerNodes(job.spaceKey);
        const condition: TaskTargetNodeSpec = {
          ...(job.targetCondition ?? {}),
          ...(job.targetDeviceId ? { nodeId: job.targetDeviceId } : {}),
          requireRemoteExec: true,
        };
        const candidate = peers.find(
          (n) => !n.isCurrentDevice && nodeSatisfiesCondition(n, condition, { requireOnline: true }),
        );
        if (!candidate) continue;

        const claimed = this.deps.store.workspace.claimSpacePeerJob(job.id, candidate.deviceId);
        if (!claimed) continue;

        this.inFlightJobIds.add(job.id);
        dispatched += 1;
        this.deps.onQueueChanged?.();

        try {
          const result = await this.deps.dispatchToPeer({
            targetDeviceId: candidate.deviceId,
            spaceKey: job.spaceKey,
            method: job.method,
            payload: {
              ...job.payload,
              spaceKey: job.spaceKey,
              ...(job.rootTaskId ? { rootTaskId: job.rootTaskId } : {}),
              ...(job.idempotencyKey ? { idempotencyKey: job.idempotencyKey } : {}),
            },
          });
          if (this.stopped) break;
          // Never mark an still-running peer job (e.g. duplicate idempotency hit) as completed with empty output
          if (result && typeof result === "object" && result.status === "running") {
            const next = this.deps.store.workspace.requeueSpacePeerJob(job.id, "目标节点仍在执行中，稍后复查结果");
            if (next?.status === "failed") {
              failed += 1;
              await this.deps.onJobSettled?.(next);
            }
          } else {
            const settled = this.deps.store.workspace.completeSpacePeerJob(job.id, {
              status: "completed",
              result,
            });
            if (settled) {
              completed += 1;
              await this.deps.onJobSettled?.(settled);
            }
          }
          this.deps.onQueueChanged?.();
        } catch (err) {
          if (this.stopped) break;
          const msg = err instanceof Error ? err.message : String(err);
          const transientOffline = /DEVICE_OFFLINE|离线|offline|ECONNRESET|timeout/i.test(msg);
          if (transientOffline) {
            const next = this.deps.store.workspace.requeueSpacePeerJob(job.id, msg);
            if (next?.status === "failed") {
              failed += 1;
              await this.deps.onJobSettled?.(next);
            }
          } else {
            const settled = this.deps.store.workspace.completeSpacePeerJob(job.id, {
              status: "failed",
              errorMessage: msg,
            });
            if (settled) {
              failed += 1;
              await this.deps.onJobSettled?.(settled);
            }
          }
          this.deps.onQueueChanged?.();
        } finally {
          this.inFlightJobIds.delete(job.id);
        }
      }
      return { dispatched, completed, failed };
    } finally {
      this.draining = false;
      if (this.drainPending && !this.stopped) {
        this.drainPending = false;
        this.drainImmediate = setImmediate(() => {
          this.drainImmediate = undefined;
          if (this.stopped) return;
          void this.drainReadyJobs().catch(() => {});
        });
      }
    }
  }
}

export type SpacePeerPipelineTemplateId = "dual_os_git_verify" | "cross_node_command_matrix";

export interface SpacePeerPipelineInput {
  template: SpacePeerPipelineTemplateId;
  spaceKey: string;
  rootTaskId?: string;
  branch?: string;
  localVerifyCommand?: string;
  remoteVerifyCommand: string;
  targetOs?: "darwin" | "win32" | "linux";
  targetNodeId?: string;
  toolchains?: string[];
  captureRelPaths?: string[];
  captureBrowserScreenshot?: boolean;
  queueIfOffline?: boolean;
  timeoutSec?: number;
}

export interface SpacePeerPipelineStageOutcome {
  stage: string;
  nodeId: string;
  nodeName: string;
  os: string;
  status: "completed" | "failed" | "queued" | "skipped";
  command?: string;
  exitCode?: number | null;
  durationMs?: number;
  stdoutTail?: string;
  stderrTail?: string;
  queueJobId?: string;
  error?: string;
  captures?: Array<{ name: string; artifactId?: string; relPath?: string; sizeBytes: number }>;
}

export interface SpacePeerPipelineReport {
  ok: boolean;
  pipelineId: string;
  template: SpacePeerPipelineTemplateId;
  spaceKey: string;
  branch?: string;
  status: "passed" | "partial_queued" | "failed";
  stages: SpacePeerPipelineStageOutcome[];
  summaryMarkdown: string;
}

export async function runSpacePeerPipeline(
  input: SpacePeerPipelineInput,
  deps: {
    localNode: SpacePeerNodeSummary;
    peerNodes: readonly SpacePeerNodeSummary[];
    runLocalCommand: (command: string, timeoutSec: number) => Promise<SpacePeerExecResult>;
    runRemoteCommand: (params: {
      nodeId?: string;
      targetCondition?: TaskTargetNodeSpec;
      command: string;
      timeoutSec: number;
      queueIfOffline?: boolean;
      idempotencyKey?: string;
    }) => Promise<SpacePeerExecResult>;
    captureFromPeer?: (params: {
      nodeId: string;
      kind: "file" | "browser_screenshot";
      relPath?: string;
    }) => Promise<SpacePeerCaptureResult>;
  },
): Promise<SpacePeerPipelineReport> {
  const pipelineId = `sppipe_${randomUUID().slice(0, 10)}`;
  const timeoutSec = Math.max(15, Math.min(600, Math.floor(input.timeoutSec ?? 180)));
  const stages: SpacePeerPipelineStageOutcome[] = [];

  if (input.template === "dual_os_git_verify") {
    // Stage 1: Optional local verification before remote build
    if (input.localVerifyCommand?.trim()) {
      const localRes = await deps.runLocalCommand(input.localVerifyCommand.trim(), timeoutSec);
      stages.push({
        stage: "local_verify",
        nodeId: deps.localNode.deviceId,
        nodeName: deps.localNode.deviceName,
        os: deps.localNode.os ?? process.platform,
        status: localRes.ok ? "completed" : "failed",
        command: input.localVerifyCommand.trim(),
        exitCode: localRes.exitCode,
        durationMs: localRes.durationMs,
        stdoutTail: localRes.stdout.slice(-1600),
        stderrTail: localRes.stderr.slice(-1600),
      });
      if (!localRes.ok) {
        return finalizePipelineReport(pipelineId, input, stages);
      }
    }

    // Stage 2: Remote node git fetch/checkout + verify command
    const cleanBranch = input.branch?.trim();
    if (cleanBranch && !/^[A-Za-z0-9._/@-]+$/.test(cleanBranch)) {
      throw new Error(`分支名包含非法字符：${cleanBranch}`);
    }
    const remoteCmd = cleanBranch
      ? `git fetch origin ${cleanBranch} && git checkout ${cleanBranch} && git pull --ff-only origin ${cleanBranch} && (${input.remoteVerifyCommand.trim()})`
      : input.remoteVerifyCommand.trim();
    const targetCondition: TaskTargetNodeSpec = {
      ...(input.targetNodeId ? { nodeId: input.targetNodeId } : {}),
      ...(input.targetOs ? { os: input.targetOs } : {}),
      ...(input.toolchains?.length ? { toolchains: input.toolchains } : {}),
      requireRemoteExec: true,
      queueIfOffline: input.queueIfOffline ?? true,
    };

    const remoteRes = await deps.runRemoteCommand({
      nodeId: input.targetNodeId,
      targetCondition,
      command: remoteCmd,
      timeoutSec,
      queueIfOffline: input.queueIfOffline ?? true,
      idempotencyKey: `${pipelineId}:remote_verify`,
    });

    const captures: SpacePeerPipelineStageOutcome["captures"] = [];
    if (remoteRes.ok && remoteRes.nodeId && deps.captureFromPeer) {
      for (const relPath of (input.captureRelPaths ?? []).slice(0, 6)) {
        try {
          const cap = await deps.captureFromPeer({ nodeId: remoteRes.nodeId, kind: "file", relPath });
          captures.push({ name: cap.name, artifactId: cap.artifactId, relPath: cap.relPath, sizeBytes: cap.sizeBytes });
        } catch {
          // Best-effort capture; primary command result stays intact
        }
      }
      if (input.captureBrowserScreenshot) {
        try {
          const shot = await deps.captureFromPeer({ nodeId: remoteRes.nodeId, kind: "browser_screenshot" });
          captures.push({ name: shot.name, artifactId: shot.artifactId, sizeBytes: shot.sizeBytes });
        } catch {
          // Best-effort
        }
      }
    }

    stages.push({
      stage: "remote_verify",
      nodeId: remoteRes.nodeId || input.targetNodeId || "queued",
      nodeName: remoteRes.nodeName || input.targetNodeId || input.targetOs || "target-node",
      os: remoteRes.os || input.targetOs || "unknown",
      status: remoteRes.status === "queued" ? "queued" : remoteRes.ok ? "completed" : "failed",
      command: remoteCmd,
      exitCode: remoteRes.exitCode,
      durationMs: remoteRes.durationMs,
      stdoutTail: remoteRes.stdout.slice(-1600),
      stderrTail: remoteRes.stderr.slice(-1600),
      ...(remoteRes.queueJobId ? { queueJobId: remoteRes.queueJobId } : {}),
      ...(captures.length ? { captures } : {}),
    });

    return finalizePipelineReport(pipelineId, input, stages);
  }

  // cross_node_command_matrix: fan out across local + all matching online authorized peers
  const targets = deps.peerNodes.filter(
    (n) => !n.isCurrentDevice && nodeSatisfiesCondition(n, {
      ...(input.targetOs ? { os: input.targetOs } : {}),
      ...(input.toolchains?.length ? { toolchains: input.toolchains } : {}),
      requireRemoteExec: true,
    }, { requireOnline: true }),
  );

  if (input.localVerifyCommand?.trim()) {
    const localRes = await deps.runLocalCommand(input.localVerifyCommand.trim(), timeoutSec);
    stages.push({
      stage: `matrix:${deps.localNode.deviceName}`,
      nodeId: deps.localNode.deviceId,
      nodeName: deps.localNode.deviceName,
      os: deps.localNode.os ?? process.platform,
      status: localRes.ok ? "completed" : "failed",
      command: input.localVerifyCommand.trim(),
      exitCode: localRes.exitCode,
      durationMs: localRes.durationMs,
      stdoutTail: localRes.stdout.slice(-1200),
      stderrTail: localRes.stderr.slice(-1200),
    });
  }

  const remoteResults = await Promise.all(
    targets.map(async (node) => {
      try {
        const res = await deps.runRemoteCommand({
          nodeId: node.deviceId,
          command: input.remoteVerifyCommand.trim(),
          timeoutSec,
          queueIfOffline: false,
          idempotencyKey: `${pipelineId}:${node.deviceId}`,
        });
        return {
          stage: `matrix:${node.deviceName}`,
          nodeId: node.deviceId,
          nodeName: node.deviceName,
          os: res.os || node.os || "unknown",
          status: res.ok ? ("completed" as const) : ("failed" as const),
          command: input.remoteVerifyCommand.trim(),
          exitCode: res.exitCode,
          durationMs: res.durationMs,
          stdoutTail: res.stdout.slice(-1200),
          stderrTail: res.stderr.slice(-1200),
        };
      } catch (err) {
        return {
          stage: `matrix:${node.deviceName}`,
          nodeId: node.deviceId,
          nodeName: node.deviceName,
          os: node.os || "unknown",
          status: "failed" as const,
          command: input.remoteVerifyCommand.trim(),
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }),
  );
  stages.push(...remoteResults);
  return finalizePipelineReport(pipelineId, input, stages);
}

function finalizePipelineReport(
  pipelineId: string,
  input: SpacePeerPipelineInput,
  stages: SpacePeerPipelineStageOutcome[],
): SpacePeerPipelineReport {
  const hasFailure = stages.some((s) => s.status === "failed");
  const hasQueued = stages.some((s) => s.status === "queued");
  const status: SpacePeerPipelineReport["status"] = hasFailure
    ? "failed"
    : hasQueued
      ? "partial_queued"
      : "passed";
  const rows = stages.map((s) => {
    const capText = s.captures?.length ? s.captures.map((c) => c.artifactId || c.name).join(", ") : "—";
    const durText = typeof s.durationMs === "number" ? `${(s.durationMs / 1000).toFixed(1)}s` : "—";
    const statusLabel = s.status === "completed" ? "PASS" : s.status === "queued" ? `QUEUED (${s.queueJobId ?? ""})` : "FAIL";
    return `| ${s.stage} | ${s.nodeName} (${s.os}) | ${statusLabel} | ${s.exitCode ?? "—"} | ${durText} | ${capText} |`;
  });
  const summaryMarkdown = [
    `### 多节点验收报告（${input.template} · \`${input.spaceKey}\`${input.branch ? ` · 分支 \`${input.branch}\`` : ""}）`,
    "",
    "| 阶段 | 节点 | 结果 | 退出码 | 耗时 | 产物 |",
    "| :--- | :--- | :---: | :---: | :---: | :--- |",
    ...rows,
  ].join("\n");
  return {
    ok: status === "passed",
    pipelineId,
    template: input.template,
    spaceKey: input.spaceKey,
    ...(input.branch ? { branch: input.branch } : {}),
    status,
    stages,
    summaryMarkdown,
  };
}
