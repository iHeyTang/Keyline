import { randomUUID } from "node:crypto";
import type { McpRunGrant } from "./mcp/types.ts";
import type { AgentStore } from "./store.ts";
import { workbenchReferenceIds } from "./workbench-reference.ts";

// Per-engine, ephemeral, and independent of messages, work history and uploads.
// Reopening a view must never change the data a previously sent handle reads.
const MAX_ENTRIES = 256;
const TTL_MS = 6 * 60 * 60 * 1000;
type Snapshot = {
  orgId: string;
  scopeId: string;
  capturedAt: number;
  kind: string;
  label: string;
  text: string;
};

function unavailable(): never {
  throw new Error("工作台引用已失效或不属于本轮对话，请用户重新引用。");
}

function plain(value: unknown, limit: number) {
  if (typeof value !== "string") unavailable();
  const text = value.slice(0, limit).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim();
  if (!text) unavailable();
  return text;
}

export class WorkbenchReferences {
  private readonly entries = new Map<string, Snapshot>();
  private readonly now: () => number;

  constructor(now = Date.now) {
    this.now = now;
  }

  private prune() {
    const expired = this.now() - TTL_MS;
    for (const [id, entry] of this.entries) {
      if (entry.capturedAt > expired) break;
      this.entries.delete(id);
    }
  }

  create(store: AgentStore, args: Record<string, unknown>) {
    const { orgId, scopeId } = args;
    if (typeof orgId !== "string" || !orgId || orgId !== store.workspace.getActiveOrganizationId()
      || typeof scopeId !== "string" || !/^(?:new|(?:task|channel):[^\s\x00-\x1f]{1,200})$/.test(scopeId)) unavailable();
    if (scopeId.startsWith("channel:")) {
      const channel = store.workspace.getChannel(scopeId.slice(8));
      if (channel.archived || channel.orgId !== orgId) unavailable();
    } else if (scopeId.startsWith("task:")) {
      const task = store.background.findTask(scopeId.slice(5));
      if (task?.orgId !== orgId || task.taskKind !== "matter") unavailable();
    }
    const id = "wref_" + randomUUID();
    this.prune();
    this.entries.set(id, {
      orgId, scopeId, capturedAt: this.now(), kind: plain(args.kind, 48),
      label: plain(args.label, 120), text: plain(args.text, 6000),
    });
    if (this.entries.size > MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value!);
    return { id };
  }

  bindNewTask(text: string, task: { id: string; orgId?: string }) {
    for (const id of workbenchReferenceIds(text)) {
      const entry = this.entries.get(id);
      if (entry?.scopeId === "new" && entry.orgId === task.orgId) entry.scopeId = "task:" + task.id;
    }
  }

  read(grant: McpRunGrant, id: string) {
    this.prune();
    const entry = this.entries.get(id);
    const task = grant.rootTaskId || grant.taskId;
    const scope = task ? "task:" + task : "channel:" + grant.channelId;
    if (!entry || !grant.workbenchReferenceIds?.has(id) || grant.externalLink
      || (grant.externalTrustScope ?? "owner") !== "owner"
      || entry.orgId !== grant.agent.orgId || entry.scopeId !== scope) unavailable();
    const { kind, label, text, capturedAt } = entry;
    return { kind, label, text, capturedAt };
  }
}
