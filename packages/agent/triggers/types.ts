import type {
  WakeupMatchMode,
  WakeupWatchConfig,
  WakeupWatchKind,
} from "../protocol.ts";

export type TriggerOwnerKind = "wakeup_wait" | "automation_rule";

export type TriggerRole =
  | "primary"
  | "fallback"
  | "progress"
  | "prerequisite";

export type TriggerKind = WakeupWatchKind | "plugin_source";

export type TriggerStatus =
  | "active"
  | "satisfied"
  | "triggered"
  | "paused"
  | "cancelled"
  | "expired"
  | "failed";

export interface ConnectorEventObservation {
  sourceId?: string;
  /** Provider-normalized resource key. Keep external chat/message IDs unchanged for links. */
  resourceId?: string;
  filters?: Record<string, string | string[]>;
  /** Local receipt only. Does not cross the connector RPC boundary. */
  flowDelivery?: { completed(id: string): boolean; complete(id: string): void };
  externalEventId: string;
  platform: string;
  endpointId: string;
  externalChatId: string;
  externalMessageId?: string;
  sourceKind?: string;
  mentionsBotSelf?: boolean;
  chatTitle?: string;
  senderName?: string;
  senderOpenId?: string;
  senderType?: "user" | "bot" | "app";
  isLocalManagedBot?: boolean;
  text: string;
  sourceUrl?: string;
  replyContext?: Record<string, unknown>;
  timestamp: number;
}

export interface FileBaselineSnapshot {
  mode: "exists" | "modified" | "new_file";
  exists?: boolean;
  sig?: string;
  files?: string[];
}

export interface TriggerProbeState {
  baselineHash?: string;
  lastOutputPreview?: string;
  intervalSec?: number;
}

export interface TriggerEvalScope {
  agentId: string;
  channelId: string;
  rootTaskId?: string;
}

export interface TriggerEvalDeps {
  runMicroTool?: (
    toolId: string,
    input: Record<string, unknown>,
    scope: TriggerEvalScope,
  ) => Promise<{ outputText: string; rawOutput: unknown }>;
  isMatterReady?: (matterId: string) => { ready: boolean; title: string; summary: string };
  fetcher?: (
    url: string,
    init: RequestInit,
  ) => Promise<{ ok: boolean; status: number; text: string }>;
}

export type TriggerProbeOutcome =
  | {
      outcome: "matched";
      summary: string;
      evidence?: string;
      payload?: Record<string, unknown>;
      baselineHash?: string;
      outputPreview?: string;
      entityKey?: string;
      fingerprint?: string;
    }
  | {
      outcome: "pending";
      summary: string;
      baselineHash?: string;
      outputPreview?: string;
      nextIntervalSec?: number;
    }
  | {
      outcome: "error";
      error: string;
      outputPreview?: string;
    };

export interface NormalizedTriggerEvent {
  eventId: string;
  triggerId: string;
  ownerKind: TriggerOwnerKind;
  ownerId: string;
  triggerKind: TriggerKind;
  triggerRole: TriggerRole;
  reason: "matched" | "progress" | "timeout" | "error_threshold" | "manual_trigger";
  entityKey?: string;
  fingerprint?: string;
  title?: string;
  summary: string;
  evidence?: string;
  payload?: Record<string, unknown>;
  sourceUrl?: string;
  occurredAt: number;
}

export interface NormalizedTriggerSpec {
  kind: WakeupWatchKind;
  config: WakeupWatchConfig;
  intervalSec?: number;
  nextCheckAt?: number;
  baselineHash?: string;
  signalToken?: string;
  initialSummary: string;
}

export type TriggerMatchMode = WakeupMatchMode;
export type TriggerConfig = WakeupWatchConfig;
