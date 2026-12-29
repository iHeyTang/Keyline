import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  SpacePeerCaptureResult,
  SpacePeerExecResult,
  SpacePeerReadResult,
  TaskTargetNodeSpec,
} from "../protocol.ts";
import {
  matchSpacePeerNode,
  runSpacePeerPipeline,
  type SpacePeerPipelineTemplateId,
} from "../space-peer-orchestrator.ts";
import { inferMimeType } from "../workspace-isolation.ts";
import {
  UNHANDLED_MCP_TOOL,
  type McpRunGrant,
  type McpToolContext,
} from "./types.ts";

function resolveSpaceKeyForGrant(ctx: McpToolContext, grant: McpRunGrant, rawSpaceId?: unknown): {
  spaceKey: string;
  projectId?: string;
} {
  if (typeof rawSpaceId === "string" && rawSpaceId.trim()) {
    const clean = rawSpaceId.trim();
    const byId = ctx.store.workspace.findProject(clean);
    if (byId?.spaceKey) return { spaceKey: byId.spaceKey, projectId: byId.id };
    const byKey = ctx.store.workspace.findProjectBySpaceKey(clean);
    if (byKey?.spaceKey) return { spaceKey: byKey.spaceKey, projectId: byKey.id };
    return { spaceKey: clean };
  }
  if (grant.spaceKey?.trim()) {
    return { spaceKey: grant.spaceKey.trim(), ...(grant.projectId ? { projectId: grant.projectId } : {}) };
  }
  if (grant.projectId?.trim()) {
    const proj = ctx.store.workspace.findProject(grant.projectId.trim());
    if (proj?.spaceKey) return { spaceKey: proj.spaceKey, projectId: proj.id };
  }
  const task = grant.taskId ? ctx.store.background.findTask(grant.taskId) : undefined;
  const projectId = task?.projectId;
  if (projectId) {
    const proj = ctx.store.workspace.findProject(projectId);
    if (proj?.spaceKey) return { spaceKey: proj.spaceKey, projectId: proj.id };
  }
  throw new Error("当前会话未关联具体工作空间，无法使用同空间跨设备协同工具。");
}

function parseTargetCondition(raw: unknown): TaskTargetNodeSpec | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const spec: TaskTargetNodeSpec = {};
  if (typeof obj.nodeId === "string" && obj.nodeId.trim()) spec.nodeId = obj.nodeId.trim();
  if (obj.os === "darwin" || obj.os === "win32" || obj.os === "linux") spec.os = obj.os;
  if (typeof obj.arch === "string" && obj.arch.trim()) spec.arch = obj.arch.trim();
  if (Array.isArray(obj.toolchains)) {
    const tc = obj.toolchains.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map((t) => t.trim());
    if (tc.length) spec.toolchains = tc;
  }
  if (typeof obj.requireRemoteExec === "boolean") spec.requireRemoteExec = obj.requireRemoteExec;
  if (typeof obj.queueIfOffline === "boolean") spec.queueIfOffline = obj.queueIfOffline;
  return Object.keys(spec).length > 0 ? spec : undefined;
}

export async function handleSpacePeerMcpTool(
  ctx: McpToolContext,
  grant: McpRunGrant,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  if (
    name !== "space_node_list"
    && name !== "space_node_exec"
    && name !== "space_node_read"
    && name !== "space_node_capture"
    && name !== "space_node_pipeline"
  ) {
    return UNHANDLED_MCP_TOOL;
  }
  if ((grant.externalTrustScope ?? "owner") !== "owner") {
    throw new Error("跨设备空间协同工具仅限工作区主人会话使用。");
  }
  const isReadonlyTurn = grant.executionSafetyMode === "readonly" || grant.agent.executionSafetyMode === "readonly";
  if (isReadonlyTurn && (name === "space_node_exec" || name === "space_node_pipeline")) {
    throw new Error("当前会话处于只读模式，禁止发起跨设备命令执行或流水线。");
  }
  const peerApi = ctx.callbacks.spacePeer;
  if (!peerApi) {
    throw new Error("当前运行环境尚未启用跨设备空间协同服务。");
  }

  switch (name) {
    case "space_node_list": {
      const { spaceKey, projectId } = resolveSpaceKeyForGrant(ctx, grant, args.spaceId);
      const nodes = peerApi.listSpaceNodes(spaceKey);
      const queuedJobs = peerApi.listQueuedJobs(spaceKey).slice(0, 20);
      return {
        spaceKey,
        ...(projectId ? { projectId } : {}),
        nodes,
        queuedJobs: queuedJobs.map((j) => ({
          id: j.id,
          status: j.status,
          targetDeviceId: j.targetDeviceId,
          targetCondition: j.targetCondition,
          command: typeof j.payload.command === "string" ? j.payload.command : j.method,
          attempts: j.attempts,
          createdAt: j.createdAt,
          expiresAt: j.expiresAt,
        })),
      };
    }

    case "space_node_exec": {
      const { spaceKey, projectId } = resolveSpaceKeyForGrant(ctx, grant, args.spaceId);
      const action = typeof args.action === "string" ? args.action.trim() : "run";

      if (action === "queue_list") {
        return {
          spaceKey,
          jobs: peerApi.listQueuedJobs(spaceKey),
        };
      }
      if (action === "queue_cancel") {
        const queueJobId = typeof args.queueJobId === "string" ? args.queueJobId.trim() : "";
        if (!queueJobId) throw new Error("取消排队作业时必须提供 queueJobId。");
        const cancelled = peerApi.cancelQueuedJob(queueJobId);
        return { ok: Boolean(cancelled), job: cancelled ?? null };
      }

      const rawNodeId = typeof args.nodeId === "string" ? args.nodeId.trim() : "";
      if (action === "status" || action === "cancel") {
        const jobId = typeof args.jobId === "string" ? args.jobId.trim() : "";
        if (!rawNodeId || !jobId) {
          throw new Error(`查询或中止远程异步作业时必须提供 nodeId 与 jobId。`);
        }
        return peerApi.callPeerRpc({
          targetDeviceId: rawNodeId,
          spaceKey,
          method: action === "status" ? "space_peer_job_status" : "space_peer_job_cancel",
          payload: { spaceKey, jobId },
          timeoutMs: 30_000,
        });
      }

      const command = typeof args.command === "string" ? args.command.trim() : "";
      if (!command) throw new Error("请提供要在目标节点空间目录内执行的 command。");
      const relCwd = typeof args.relCwd === "string" ? args.relCwd.trim() : "";
      const timeoutSec = Math.max(5, Math.min(600, Math.floor(Number(args.timeoutSec) || 90)));
      const asyncMode = args.async === true;
      const queueIfOffline = args.queueIfOffline === true;
      const idempotencyKey = typeof args.idempotencyKey === "string" ? args.idempotencyKey.trim() : undefined;
      const targetCondition = parseTargetCondition(args.targetCondition) ?? (rawNodeId ? { nodeId: rawNodeId } : undefined);

      const nodes = peerApi.listSpaceNodes(spaceKey);
      const localNode = nodes.find((n) => n.isCurrentDevice);
      const targetSpec: TaskTargetNodeSpec = {
        ...(targetCondition ?? {}),
        ...(rawNodeId ? { nodeId: rawNodeId } : {}),
        requireRemoteExec: true,
      };
      const remoteCandidates = nodes.filter((n) => !n.isCurrentDevice);
      const match = matchSpacePeerNode(targetSpec, undefined, remoteCandidates);

      if (!match.matched || !match.node) {
        if (queueIfOffline) {
          const { job, deduplicated } = peerApi.enqueuePeerJob({
            orgId: grant.agent.orgId,
            projectId,
            spaceKey,
            rootTaskId: grant.rootTaskId,
            taskId: grant.taskId,
            channelId: grant.channelId,
            idempotencyKey: idempotencyKey || `exec:${grant.runId}:${randomUUID().slice(0, 8)}`,
            targetDeviceId: rawNodeId || undefined,
            targetCondition: targetSpec,
            method: "space_peer_exec",
            payload: {
              spaceKey,
              command,
              ...(relCwd ? { relCwd } : {}),
              timeoutSec,
              ...(grant.rootTaskId ? { rootTaskId: grant.rootTaskId } : {}),
            },
          });
          return {
            ok: true,
            status: "queued",
            deduplicated,
            queueJobId: job.id,
            spaceKey,
            nodeId: rawNodeId || "",
            nodeName: rawNodeId || targetSpec.os || "pending-node",
            os: targetSpec.os || "unknown",
            relCwd: relCwd || ".",
            exitCode: null,
            stdout: "",
            stderr: "",
            durationMs: 0,
            redactedCount: 0,
            message: `目标节点当前离线（${match.reason ?? "暂无在线授权节点"}），作业已进入离线待执行队列（${job.id}），目标设备上线后将自动续跑并回传结果。`,
          };
        }
        const hint = localNode
          ? `${match.reason ?? "目标节点离线或未开启 allowRemoteExec"}。若希望待节点上线后自动续跑，请传 queueIfOffline: true。`
          : (match.reason ?? "目标节点不可用。");
        throw new Error(hint);
      }

      const result = await peerApi.callPeerRpc<SpacePeerExecResult>({
        targetDeviceId: match.node.deviceId,
        spaceKey,
        method: "space_peer_exec",
        payload: {
          spaceKey,
          command,
          ...(relCwd ? { relCwd } : {}),
          timeoutSec,
          ...(asyncMode ? { async: true } : {}),
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(grant.rootTaskId ? { rootTaskId: grant.rootTaskId } : {}),
        },
        timeoutMs: Math.min(660_000, (timeoutSec + 60) * 1000),
      });
      return result;
    }

    case "space_node_read": {
      const { spaceKey } = resolveSpaceKeyForGrant(ctx, grant, args.spaceId);
      const nodeId = typeof args.nodeId === "string" ? args.nodeId.trim() : "";
      const relPath = typeof args.relPath === "string" ? args.relPath.trim() : "";
      if (!nodeId || !relPath) throw new Error("请提供 nodeId 与空间内相对路径 relPath。");
      const startLine = typeof args.startLine === "number" ? args.startLine : undefined;
      const endLine = typeof args.endLine === "number" ? args.endLine : undefined;
      return peerApi.callPeerRpc<SpacePeerReadResult>({
        targetDeviceId: nodeId,
        spaceKey,
        method: "space_peer_read",
        payload: {
          spaceKey,
          relPath,
          ...(startLine !== undefined ? { startLine } : {}),
          ...(endLine !== undefined ? { endLine } : {}),
          ...(grant.rootTaskId ? { rootTaskId: grant.rootTaskId } : {}),
        },
        timeoutMs: 45_000,
      });
    }

    case "space_node_capture": {
      const { spaceKey } = resolveSpaceKeyForGrant(ctx, grant, args.spaceId);
      const nodeId = typeof args.nodeId === "string" ? args.nodeId.trim() : "";
      if (!nodeId) throw new Error("请提供目标节点 nodeId。");
      const kind = args.kind === "browser_screenshot" ? "browser_screenshot" : "file";
      const relPath = typeof args.relPath === "string" ? args.relPath.trim() : undefined;
      const tabId = typeof args.tabId === "string" ? args.tabId.trim() : undefined;
      if (kind === "file" && !relPath) {
        throw new Error("kind='file' 时必须指定空间目录内相对路径 relPath。");
      }
      const captured = await peerApi.callPeerRpc<SpacePeerCaptureResult>({
        targetDeviceId: nodeId,
        spaceKey,
        method: "space_peer_capture",
        payload: {
          spaceKey,
          kind,
          ...(relPath ? { relPath } : {}),
          ...(tabId ? { tabId } : {}),
          ...(grant.rootTaskId ? { rootTaskId: grant.rootTaskId } : {}),
        },
        timeoutMs: 90_000,
      });
      if (!captured.dataBase64) {
        throw new Error("对端节点未返回有效产物内容。");
      }
      const data = Buffer.from(captured.dataBase64, "base64");
      const destDir = join(grant.outputsDir || grant.taskDir, "peer-captures");
      mkdirSync(destDir, { recursive: true });
      const safeName = captured.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || `capture-${Date.now()}.bin`;
      const localPath = join(destDir, `${nodeId.slice(0, 12)}-${Date.now()}-${safeName}`);
      writeFileSync(localPath, data);
      const mimeType = captured.mimeType || inferMimeType(safeName);
      const artifact = ctx.store.putArtifactFromFile(grant.runId, captured.name || safeName, mimeType, localPath);
      return {
        ok: true,
        nodeId: captured.nodeId,
        spaceKey: captured.spaceKey,
        kind: captured.kind,
        name: artifact.name,
        mimeType: artifact.mimeType,
        sizeBytes: artifact.size,
        sha256: captured.sha256,
        artifactId: artifact.id,
        previewLink: `keyline://artifact/${artifact.id}`,
        autoRenderedAsCard: true,
        ...(captured.relPath ? { relPath: captured.relPath } : {}),
        ...(captured.redactedCount ? { redactedCount: captured.redactedCount } : {}),
      };
    }

    case "space_node_pipeline": {
      const { spaceKey, projectId } = resolveSpaceKeyForGrant(ctx, grant, args.spaceId);
      const template: SpacePeerPipelineTemplateId =
        args.template === "cross_node_command_matrix" ? "cross_node_command_matrix" : "dual_os_git_verify";
      const remoteVerifyCommand = typeof args.remoteVerifyCommand === "string" ? args.remoteVerifyCommand.trim() : "";
      if (!remoteVerifyCommand) {
        throw new Error("请提供对端节点校验命令 remoteVerifyCommand。");
      }
      const nodes = peerApi.listSpaceNodes(spaceKey);
      const localNode = nodes.find((n) => n.isCurrentDevice) ?? {
        deviceId: ctx.store.workspace.getOrCreateLocalDeviceId(),
        deviceName: "本机",
        os: process.platform,
        arch: process.arch,
        online: true,
        isCurrentDevice: true,
        allowRemoteExec: false,
        hasLocalCwd: Boolean(grant.cwd),
      };
      const report = await runSpacePeerPipeline(
        {
          template,
          spaceKey,
          rootTaskId: grant.rootTaskId,
          branch: typeof args.branch === "string" ? args.branch.trim() || undefined : undefined,
          localVerifyCommand: typeof args.localVerifyCommand === "string" ? args.localVerifyCommand.trim() || undefined : undefined,
          remoteVerifyCommand,
          targetOs: args.targetOs === "darwin" || args.targetOs === "win32" || args.targetOs === "linux" ? args.targetOs : undefined,
          targetNodeId: typeof args.targetNodeId === "string" ? args.targetNodeId.trim() || undefined : undefined,
          toolchains: Array.isArray(args.toolchains)
            ? args.toolchains.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
            : undefined,
          captureRelPaths: Array.isArray(args.captureRelPaths)
            ? args.captureRelPaths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
            : undefined,
          captureBrowserScreenshot: args.captureBrowserScreenshot === true,
          queueIfOffline: args.queueIfOffline !== false,
          timeoutSec: typeof args.timeoutSec === "number" ? args.timeoutSec : 180,
        },
        {
          localNode,
          peerNodes: nodes,
          runLocalCommand: (cmd, timeoutSec) => peerApi.runLocalSpaceCommand({
            spaceKey,
            ...(projectId ? { projectId } : {}),
            channelId: grant.channelId,
            agentId: grant.agentId,
            ...(grant.rootTaskId ? { rootTaskId: grant.rootTaskId } : {}),
            cwd: grant.cwd,
            command: cmd,
            timeoutSec,
          }),
          runRemoteCommand: async (rc) => {
            const res = await handleSpacePeerMcpTool(ctx, grant, "space_node_exec", {
              spaceId: projectId || spaceKey,
              ...(rc.nodeId ? { nodeId: rc.nodeId } : {}),
              ...(rc.targetCondition ? { targetCondition: rc.targetCondition } : {}),
              command: rc.command,
              timeoutSec: rc.timeoutSec,
              queueIfOffline: rc.queueIfOffline,
              idempotencyKey: rc.idempotencyKey,
            });
            return res as SpacePeerExecResult;
          },
          captureFromPeer: async (cp) => {
            const res = await handleSpacePeerMcpTool(ctx, grant, "space_node_capture", {
              spaceId: projectId || spaceKey,
              nodeId: cp.nodeId,
              kind: cp.kind,
              ...(cp.relPath ? { relPath: cp.relPath } : {}),
            });
            return res as SpacePeerCaptureResult;
          },
        },
      );
      return report;
    }

    default:
      return UNHANDLED_MCP_TOOL;
  }
}
