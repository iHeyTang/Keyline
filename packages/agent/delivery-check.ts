import type { ApprovalRequest, MatterExecutionPlan, MatterDocument } from "./protocol.ts";
import { progressText } from "./run-progress.ts";

export interface DeliveryInput {
  plan?: MatterExecutionPlan;
  answer: string;
  approvals: Pick<ApprovalRequest, "actionKind" | "status">[];
  documents: Pick<MatterDocument, "id" | "currentRevision" | "sourceRunId">[];
  toolCount: number;
  failedTools: number;
  hasOutput: boolean;
}

// Only local facts are checked. No command, URL, tool name or model-supplied
// path is executed. Existing approvals and pending activity remain authoritative.
export function checkDelivery(input: DeliveryInput, readOutputIds?: () => Set<string>) {
  const steps = input.plan?.steps ?? [];
  const open = steps.filter(s => s.status === "pending" || s.status === "in_progress");
  const blocked = steps.filter(s => s.status === "blocked").length;
  const pending = input.approvals.some(a => a.status === "pending");
  const decisions = input.approvals.filter(a => a.actionKind === "owner_escalation").length;
  const denied = input.approvals.some(a => a.actionKind !== "owner_escalation" && a.status === "rejected");
  const suggestion = /```a2ui\s+[\s\S]*?"prompt"\s*:/.test(input.answer);
  const refs = [...new Set(Array.from(input.answer.matchAll(/keyline:\/\/(?:artifact|doc)\/[\w:-]+/g), m => m[0]))].slice(0,32);
  const artifacts = refs.filter(r => r.startsWith("keyline://artifact/"));
  const documents = refs.filter(r => r.startsWith("keyline://doc/"));
  const ids = artifacts.length && !pending && !denied ? readOutputIds?.() : undefined;
  const missingArtifacts = ids ? artifacts.filter(r => !ids.has(r.slice("keyline://artifact/".length))).length : 0;
  const missingDocs = documents.filter(r => !input.documents.some(d => d.id === r.slice("keyline://doc/".length))).length;
  const noProgress = !progressText(input.answer) && !input.hasOutput;
  const reason = pending ? "waiting" : denied ? "denied" : blocked ? "blocked"
    : missingDocs || missingArtifacts ? "unverified_reference"
    : noProgress ? "no_progress" : open.length ? "unfinished_plan" : "observed";
  return {
    reason, planRevision: input.plan?.revision, open: open.length, blocked, decisions, denied,
    suggestion, toolCount: input.toolCount, failedTools: input.failedTools, missingDocs, missingArtifacts,
    checkedOutputs: Boolean(ids), unverifiedOutputs: ids ? 0 : artifacts.length,
  };
}
