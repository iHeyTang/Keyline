import type { RunUsage } from "./protocol.ts";
import type { SubagentModelTier } from "./subagent-tiers.ts";

export const SUBAGENT_MAX_STEPS = 40;

export interface SubagentLiveStep {
  id: string;
  kind: "thinking" | "tool";
  name: string;
  label: string;
  status: "running" | "completed" | "failed";
  startedAt: number;
  finishedAt?: number;
  detail?: string;
}

export interface SubagentProgressPayload {
  __keylineSubagent: 1;
  executionPath: "external_adapter" | "in_process_pi";
  providerId: string;
  providerName: string;
  providerPreset?: string;
  model?: string;
  tier?: SubagentModelTier;
  title?: string;
  readOnly: boolean;
  status: "running" | "completed" | "failed";
  startedAt: number;
  finishedAt?: number;
  durationMs: number;
  activeLabel?: string;
  steps: SubagentLiveStep[];
  output?: string;
  error?: string;
  usage?: RunUsage;
  jobId?: string;
  asyncMode?: "sync" | "async" | "detached";
}

const SUBAGENT_TOOL_NAME_RE = /^(?:(?:mcp__keyline(?:-[0-9a-f]{8})?__|mcp_keyline_))?(run_engine_subagent|subagent)$/i;

export function isSubagentToolName(name: string | undefined | null): boolean {
  if (!name) return false;
  return SUBAGENT_TOOL_NAME_RE.test(name.trim());
}

export function extractCanonicalSubagentToolName(
  name: string | undefined | null,
): "run_engine_subagent" | "subagent" | undefined {
  if (!name) return undefined;
  const match = SUBAGENT_TOOL_NAME_RE.exec(name.trim());
  const canon = match?.[1]?.toLowerCase();
  if (canon === "run_engine_subagent" || canon === "subagent") return canon;
  return undefined;
}

export function parseSubagentProgressPayload(raw: string | undefined | null): SubagentProgressPayload | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.includes("__keylineSubagent")) return null;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || parsed.__keylineSubagent !== 1) return null;
    if (typeof parsed.providerId !== "string" || typeof parsed.providerName !== "string") return null;
    const status = parsed.status === "completed" || parsed.status === "failed" ? parsed.status : "running";
    const executionPath = parsed.executionPath === "in_process_pi" ? "in_process_pi" : "external_adapter";
    const steps: SubagentLiveStep[] = Array.isArray(parsed.steps)
      ? parsed.steps
        .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object" && !Array.isArray(s)))
        .slice(0, SUBAGENT_MAX_STEPS)
        .map((s, idx) => ({
          id: typeof s.id === "string" && s.id.trim() ? s.id.trim() : `step-${idx + 1}`,
          kind: s.kind === "thinking" ? "thinking" : "tool",
          name: typeof s.name === "string" && s.name.trim() ? s.name.trim() : "tool",
          label: typeof s.label === "string" && s.label.trim() ? s.label.trim() : "处理中",
          status: s.status === "completed" || s.status === "failed" ? s.status : "running",
          startedAt: typeof s.startedAt === "number" && Number.isFinite(s.startedAt) ? s.startedAt : Date.now(),
          ...(typeof s.finishedAt === "number" && Number.isFinite(s.finishedAt) ? { finishedAt: s.finishedAt } : {}),
          ...(typeof s.detail === "string" && s.detail.trim() ? { detail: s.detail.trim() } : {}),
        }))
      : [];
    return {
      __keylineSubagent: 1,
      executionPath,
      providerId: parsed.providerId,
      providerName: parsed.providerName,
      ...(typeof parsed.providerPreset === "string" && parsed.providerPreset.trim() ? { providerPreset: parsed.providerPreset.trim() } : {}),
      ...(typeof parsed.model === "string" && parsed.model.trim() ? { model: parsed.model.trim() } : {}),
      ...(parsed.tier === "light" || parsed.tier === "balanced" || parsed.tier === "heavy" ? { tier: parsed.tier } : {}),
      ...(typeof parsed.title === "string" && parsed.title.trim() ? { title: parsed.title.trim() } : {}),
      readOnly: parsed.readOnly !== false,
      status,
      startedAt: typeof parsed.startedAt === "number" && Number.isFinite(parsed.startedAt) ? parsed.startedAt : Date.now(),
      ...(typeof parsed.finishedAt === "number" && Number.isFinite(parsed.finishedAt) ? { finishedAt: parsed.finishedAt } : {}),
      durationMs: typeof parsed.durationMs === "number" && Number.isFinite(parsed.durationMs) ? Math.max(0, parsed.durationMs) : 0,
      ...(typeof parsed.activeLabel === "string" && parsed.activeLabel.trim() ? { activeLabel: parsed.activeLabel.trim() } : {}),
      steps,
      ...(typeof parsed.output === "string" ? { output: parsed.output } : {}),
      ...(typeof parsed.error === "string" && parsed.error.trim() ? { error: parsed.error.trim() } : {}),
      ...(parsed.usage && typeof parsed.usage === "object" && !Array.isArray(parsed.usage) ? { usage: parsed.usage as RunUsage } : {}),
      ...(typeof parsed.jobId === "string" && parsed.jobId.trim() ? { jobId: parsed.jobId.trim() } : {}),
      ...(parsed.asyncMode === "sync" || parsed.asyncMode === "async" || parsed.asyncMode === "detached"
        ? { asyncMode: parsed.asyncMode }
        : {}),
    };
  } catch {
    return null;
  }
}

const COMPACT_SUBAGENT_MAX_STEPS = 16;
const COMPACT_SUBAGENT_MAX_OUTPUT_CHARS = 480;

/**
 * Produces a strictly whitelisted, always-valid compact JSON snapshot of a
 * subagent progress payload for list/mobile projections while marking full
 * outputs as deferred so callers can fetch full detail via `tool_output`.
 */
export function compactSubagentProgressPayload(
  raw: string | undefined | null,
): { compactJson: string; deferred: boolean } | null {
  const payload = parseSubagentProgressPayload(raw);
  if (!payload) return null;
  const truncatedSteps = payload.steps.length > COMPACT_SUBAGENT_MAX_STEPS;
  const visibleSteps = truncatedSteps
    ? payload.steps.slice(-COMPACT_SUBAGENT_MAX_STEPS)
    : payload.steps;
  const compactSteps: SubagentLiveStep[] = visibleSteps.map((s) => ({
    id: s.id,
    kind: s.kind,
    name: s.name,
    label: s.label.length > 72 ? `${s.label.slice(0, 71)}…` : s.label,
    status: s.status,
    startedAt: s.startedAt,
    ...(s.finishedAt !== undefined ? { finishedAt: s.finishedAt } : {}),
    ...(s.detail ? { detail: s.detail.length > 96 ? `${s.detail.slice(0, 95)}…` : s.detail } : {}),
  }));
  const rawOutput = payload.output ?? "";
  const truncatedOutput = rawOutput.length > COMPACT_SUBAGENT_MAX_OUTPUT_CHARS;
  const compactOutput = truncatedOutput
    ? `${rawOutput.slice(0, COMPACT_SUBAGENT_MAX_OUTPUT_CHARS).trimEnd()}…`
    : (payload.output !== undefined ? payload.output : undefined);
  const compact: SubagentProgressPayload = {
    __keylineSubagent: 1,
    executionPath: payload.executionPath,
    providerId: payload.providerId,
    providerName: payload.providerName,
    ...(payload.providerPreset ? { providerPreset: payload.providerPreset } : {}),
    ...(payload.model ? { model: payload.model } : {}),
    ...(payload.tier ? { tier: payload.tier } : {}),
    ...(payload.title ? { title: payload.title } : {}),
    readOnly: payload.readOnly,
    status: payload.status,
    startedAt: payload.startedAt,
    ...(payload.finishedAt !== undefined ? { finishedAt: payload.finishedAt } : {}),
    durationMs: payload.durationMs,
    ...(payload.activeLabel ? { activeLabel: payload.activeLabel } : {}),
    steps: compactSteps,
    ...(compactOutput !== undefined ? { output: compactOutput } : {}),
    ...(payload.error ? { error: payload.error } : {}),
    ...(payload.usage ? { usage: payload.usage } : {}),
    ...(payload.jobId ? { jobId: payload.jobId } : {}),
    ...(payload.asyncMode ? { asyncMode: payload.asyncMode } : {}),
  };
  return {
    compactJson: JSON.stringify(compact),
    deferred: truncatedOutput || truncatedSteps,
  };
}
