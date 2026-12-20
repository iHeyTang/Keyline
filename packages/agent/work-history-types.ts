// Only the host exchanges these records. Never forward artifact, task or workspace IDs to a tool.
import type { Artifact } from "./protocol.ts";

export interface WorkMaterial extends Artifact {
  hash?: string;
  keys?: string[];
  batch?: string;
  previousId?: string;
  missing?: boolean;
}

export interface WorkTask {
  id: string;
  title: string;
  orgId: string;
  projectId?: string;
  agentId?: string;
  owner?: string;
  project?: string;
  status: "active" | "waiting" | "closed" | "cancelled";
  updatedAt: number;
  reason?: string;
  summary?: string;
  question?: string;
  toolId?: string;
  toolVersion?: string;
}

export interface WorkSnapshot {
  id: string;
  summary: string;
  savedAt: number;
  toolId?: string;
  toolVersion?: string;
  data?: Record<string, unknown>;
  materials: WorkMaterial[];
}

export interface WorkDetail extends WorkTask {
  materials: WorkMaterial[];
  outputs: WorkMaterial[];
  documents: { id: string; title: string; docKey?: string }[];
  snapshots: WorkSnapshot[];
}

export interface WorkSearchInput {
  orgId: string;
  projectId?: string;
  question?: string;
  query?: string;
  manual?: boolean;
  locale?: string;
  materials?: {name: string; size?: number; hash?: string; keys?: string[]}[];
  excludeTaskId?: string;
  onlyTaskId?: string;
  toolId?: string;
}

export interface WorkSaveInput {
  orgId: string;
  taskId?: string;
  projectId?: string;
  agentId?: string;
  requestId: string;
  title: string;
  question?: string;
  summary: string;
  toolId?: string;
  toolVersion?: string;
  data?: Record<string,unknown>;
  materials: {
    name: string;
    mimeType: string;
    base64?: string;
    artifactId?: string;
    keys?: string[];
    batch?: string;
    previousId?: string;
  }[];
  expectedUpdatedAt?: number;
}
