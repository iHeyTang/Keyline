/** Aggregate on the initiating device. Never retain RPC strings, SDP or identities. */
export const METRICS_CAPABILITY = "workspace_p2p_metrics.v1";
export const METHOD_METRICS_CAPABILITY = "workspace_p2p_methods.v1";

// Only these fixed labels can leave the viewer. Never serialize a dynamic RPC name.
const methods = new Set([
  "channel_workspace_bundle", "snapshot", "matter_xray", "run_trace", "run_logs", "tool_output",
  "doc_get", "doc_list", "artifact_read", "workspace_file_read", "run_tool_image_read", "send",
  "matter_create", "matter_instruct", "attachment", "event",
]);
type Counter = { method: string; directBytes: number; relayBytes: number; directRequests: number; relayRequests: number };
export type PeerFailure = "negotiation" | "signaling" | "timeout" | "channel_closed" | "ice_failed" | "heartbeat";

const encoder = new TextEncoder();
// encodeInto avoids an additional allocation the size of a file or a snapshot.
const scratch = new Uint8Array(32 * 1024);
function byteLength(value: string | number) {
  if (typeof value === "number") return value;
  let offset = 0, bytes = 0;
  while (offset < value.length) {
    const { read, written } = encoder.encodeInto(value.slice(offset), scratch);
    bytes += written;
    offset += read;
  }
  return bytes;
}

function emptyBatch() {
  return {
    directBytes: 0, relayBytes: 0, successes: 0, connectMs: 0, fallbacks: 0, recoveries: 0, recoveryMs: 0,
    failures: {} as Partial<Record<PeerFailure, number>>,
  };
}

export class WorkspaceQuality {
  private batch = emptyBatch();
  private flushTimer?: ReturnType<typeof setTimeout>;
  private enabled = false;
  private detailed = false;
  private readonly counters = new Map<string, Counter>();
  private outage?: number;
  private dirty = false;

  private readonly send: (frame: Record<string, unknown>) => boolean;

  constructor(send: (frame: Record<string, unknown>) => boolean) { this.send = send; }

  configure(enabled: boolean, detailed = false) {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    this.enabled = enabled;
    this.detailed = detailed;
    this.counters.clear();
    this.batch = emptyBatch();
    this.dirty = false;
    this.outage = undefined;
  }

  leaveTarget() {
    this.outage = undefined;
    this.flush();
  }

  private changed() {
    this.dirty = true;
    if (this.flushTimer !== undefined) return;
    this.flushTimer = setTimeout(() => this.flush(), 10_000);
    if (typeof this.flushTimer === "object") this.flushTimer.unref?.();
  }

  /** Only the viewer counts sent/received application frames, not ICE or heartbeats. */
  traffic(route: "directBytes" | "relayBytes", value: number | string, method: unknown = "other", request = false) {
    if (!this.enabled) return;
    const n = byteLength(value);
    if (!Number.isSafeInteger(n) || n <= 0) return;
    if (this.batch[route] + n > 1024 ** 3) this.flush();
    this.batch[route] += n;
    if (this.detailed) {
      const label = typeof method === "string" && methods.has(method) ? method : "other";
      let counter = this.counters.get(label);
      if (!counter) {
        counter = { method: label, directBytes: 0, relayBytes: 0, directRequests: 0, relayRequests: 0 };
        this.counters.set(label, counter);
      }
      counter[route] += n;
      if (request) counter[route === "directBytes" ? "directRequests" : "relayRequests"]++;
    }
    this.changed();
  }

  connected(started: number) {
    if (!this.enabled) return;
    const now = Date.now();
    this.batch.successes++;
    this.batch.connectMs += Math.max(0, Math.min(120_000, now - started));
    if (this.outage !== undefined) {
      this.batch.recoveries++;
      this.batch.recoveryMs += Math.max(0, Math.min(86_400_000, now - this.outage));
      this.outage = undefined;
    }
    this.changed();
    this.flush();
  }

  failed(reason: PeerFailure) {
    if (!this.enabled) return;
    this.batch.failures[reason] = (this.batch.failures[reason] ?? 0) + 1;
    this.changed();
    this.flush();
  }

  fallback() {
    if (!this.enabled) return;
    this.outage ??= Date.now();
    this.batch.fallbacks++;
    this.changed();
    this.flush();
  }

  flush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (!this.enabled || !this.dirty) return;
    const batch = this.counters.size ? { ...this.batch, methods: [...this.counters.values()] } : this.batch;
    this.counters.clear();
    this.batch = emptyBatch();
    this.dirty = false;
    // Best effort. A disconnected socket must not block traffic or queue a report
    // which could later be attributed to a different authenticated session.
    try { this.send({ type: "workspace:metrics", ...batch }); } catch { /* No retries across sockets. */ }
  }
}
