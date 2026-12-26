/** Aggregate on the initiating device. Never retain RPC strings, SDP or identities. */
export const METRICS_CAPABILITY = "workspace_p2p_metrics.v1";
export const METHOD_METRICS_CAPABILITY = "workspace_p2p_methods.v1";
export const ICE_DIAGNOSTICS_CAPABILITY = "workspace_p2p_ice_diagnostics.v1";

// Only these fixed labels can leave the viewer. Never serialize a dynamic RPC name.
const methods = new Set([
  "channel_workspace_bundle", "snapshot", "matter_xray", "run_trace", "run_logs", "tool_output",
  "doc_get", "doc_list", "artifact_read", "workspace_file_read", "run_tool_image_read", "send",
  "matter_create", "matter_instruct", "matter_independent_verify", "matter_review_action", "matter_set_project",
  "workspace_migrate_legacy_chats", "memory_undo_learning_receipt", "attachment", "event",
]);
type Counter = { method: string; directBytes: number; relayBytes: number; directRequests: number; relayRequests: number };
export type PeerFailure = "negotiation" | "signaling" | "timeout" | "channel_closed" | "ice_failed" | "heartbeat";
export type IceCandidates = "both" | "local_missing" | "remote_missing" | "neither" | "unknown";

function globalIpv6(host: string) {
  // Global unicast (2000::/3), excluding the two documentation prefixes.
  if (!/^[23][0-9a-f]{3}:/i.test(host)) return false;
  try {
    const normalized = new URL("http://[" + host + "]").hostname;
    return !/^\[(?:2001:db8:|3fff:[0-9a-f]{0,3}:)/i.test(normalized);
  } catch { return false; }
}

/** Retain only evidence flags for one side of one attempt. An unfinished
 * collection can prove presence, never absence. */
export class IceObservation {
  private present = false;
  private complete = false;

  candidate(value: string) {
    if (this.present) return;
    const match = /^candidate:\S+ 1 (?:udp|tcp) \d+ (\S+) \d+ typ (host|srflx|prflx)\b/i.exec(value);
    if (match) this.present = match[2].toLowerCase() !== "host" || globalIpv6(match[1]);
  }

  description(sdp: string, complete = false) {
    for (const line of sdp.split(/\r?\n/)) {
      if (line.startsWith("a=candidate:")) this.candidate(line.slice(2));
      if (line === "a=end-of-candidates") this.complete = true;
    }
    if (complete) this.complete = true;
  }

  compare(remote: IceObservation, locallyComplete = false): IceCandidates {
    if ((!this.present && !this.complete && !locallyComplete) || (!remote.present && !remote.complete)) return "unknown";
    if (this.present) return remote.present ? "both" : "remote_missing";
    return remote.present ? "local_missing" : "neither";
  }
}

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
  const batch = {
    directBytes: 0, relayBytes: 0, successes: 0, connectMs: 0, fallbacks: 0, recoveries: 0, recoveryMs: 0,
    failures: {} as Partial<Record<PeerFailure, number>>,
  };
  return batch as typeof batch & { iceCandidates?: Partial<Record<IceCandidates, number>> };
}

export class WorkspaceQuality {
  private batch = emptyBatch();
  private flushTimer?: ReturnType<typeof setTimeout>;
  private enabled = false;
  private detailed = false;
  private diagnoseIce = false;
  private readonly counters = new Map<string, Counter>();
  private outage?: number;
  private dirty = false;

  private readonly send: (frame: Record<string, unknown>) => boolean;

  constructor(send: (frame: Record<string, unknown>) => boolean) { this.send = send; }

  configure(enabled: boolean, detailed = false, diagnoseIce = false) {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    this.enabled = enabled;
    this.detailed = detailed;
    this.diagnoseIce = diagnoseIce;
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

  failed(reason: PeerFailure, observation: IceCandidates = "unknown") {
    if (!this.enabled) return;
    this.batch.failures[reason] = (this.batch.failures[reason] ?? 0) + 1;
    if (this.diagnoseIce) {
      const kind = reason === "signaling" || reason === "negotiation" ? "unknown" : observation;
      const counts = this.batch.iceCandidates ??= {};
      counts[kind] = (counts[kind] ?? 0) + 1;
    }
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
