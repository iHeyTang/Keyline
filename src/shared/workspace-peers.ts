import type { RtcFactory, RtcLink } from "./workspace-rtc.ts";
import { packArtifactReply, unpackArtifactReply } from "./workspace-artifact.ts";
import { packUpload, unpackUpload } from "./workspace-upload.ts";

import {
  ICE_DIAGNOSTICS_CAPABILITY, METHOD_METRICS_CAPABILITY, METRICS_CAPABILITY, WorkspaceQuality, type PeerFailure,
} from "./workspace-quality.ts";

export const TRICKLE_CAPABILITY = "workspace_p2p_trickle.v1";
export const PEER_CAPABILITY = "workspace_p2p.v1";
export const RECEIPT_METHOD = "workspace_peer_receipt";
type Fields = Record<string, unknown>;
type Reply = { ok: true; result?: unknown } | { ok: false; error: string };
type Relay = (method: string, args: Fields) => Promise<unknown>;
type Device = { deviceId: string; online: boolean; capabilities?: { supportedFeatures?: string[] } };

// Only these device-scoped reads can be retried without a receipt. Cloud-owned
// operations (notably approvals, sync, account changes and offline jobs) stay on HTTP.
const reads = new Set([
  "snapshot", "channel_workspace_bundle", "history_anchor", "run_trace", "run_logs", "tool_output",
  "request_lookup", "organizations_list", "agents_list", "agent_get", "agent_workspace_info",
  "channels_list", "channel_get", "channel_sessions_list", "mailbox_list", "inbox_list", "activity_feed",
  "projects_list", "project_wiki_tree", "project_wiki_read", "project_wiki_history", "project_wiki_diff",
  "doc_get", "doc_list", "doc_revisions", "matter_list", "matters_list", "matter_xray", "matter_usage", "all_tasks_list",
  "matter_workspace_diff", "matter_workspace_delivery_profile", "matter_workspace_undo_list",
  "background_snapshot", "background_detail", "background_request_lookup", "workspace_fulltext_search",
  "workspace_files_list", "workspace_files_search", "workspace_file_read", "artifact_get", "artifact_read",
  "run_tool_image_read", "run_tool_image_resolve", "memory_list", "memory_graph", "memory_graph_versions", "working_routines_list",
  "skills_list", "tools_list", "plugins_list", "quick_actions_list", "staged_actions_list", "approvals_list",
  "workspace_review_settings_get",
]);
const writes = new Set([
  "send", "matter_create", "matter_instruct", "stop", "matter_stop_turn", "matter_mark_viewed", "channel_mark_viewed",
  "matter_independent_verify", "matter_review_action", "matter_set_project", "agent_set_secretary",
  "workspace_migrate_legacy_chats", "memory_undo_learning_receipt", "workspace_review_settings_set",
]);
const liveEvents = new Set([
  "conversation-updated", "agent-delta", "agent-runtime-error", "plugin-event", "a2ui-session-update", "learning-receipt",
]);
const uuid = /^[a-f0-9-]{36}$/i;
const leaseMs = 65_000;
const maxPending = 32;
const uncertain = "未收到原电脑的执行确认，请刷新后检查。";

interface Peer {
  id: string;
  device: string;
  link: RtcLink;
  caller: boolean;
  started: number;
  trickle: boolean;
  descriptionSent: boolean;
  localCandidates: string[];
  receivedCandidates: number;
  candidateSignalLost?: boolean;
  ready: boolean;
  sequence: number;
  deadline: number;
  timer: ReturnType<typeof setTimeout>;
  renewal?: ReturnType<typeof setInterval>;
  pending: Map<number, { method: string; binary?: Fields; finish(reply?: Reply): void }>;
  artifactBinary?: boolean;
  attachmentBinary?: boolean;
  mobileViewer?: boolean;
  running: number;
  uploading: number;
  receiptKey: string;
}
interface Journal {
  peerId: string;
  lastWrite: number;
  results: Map<number, Promise<Reply>>;
  expiry?: ReturnType<typeof setTimeout>;
}

function validCandidate(value: unknown): value is string {
  return typeof value === "string" && value.length <= 1024 && /^candidate:[ -~]+$/.test(value);
}
function isObject(value: unknown): value is Fields {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function unpack(reply: Reply) {
  if (!reply.ok) throw new Error(reply.error);
  return reply.result;
}
function detach(timer: ReturnType<typeof setTimeout>) {
  if (typeof timer === "object") timer.unref?.();
}

interface Options {
  create: RtcFactory;
  signal: (frame: Fields) => boolean;
  allowed: () => boolean;
  event: (frame: Fields) => void;
  refresh: (deviceId: string) => void;
  execute?: (deviceId: string, reqId: string, method: string, args: Fields) => Promise<unknown>;
}

/** One controller per authenticated WebSocket. Signaling and authorization
 * remain on that socket. The first workspace read never waits for ICE. */
export class WorkspacePeers {
  private readonly options: Options;
  private ice?: string[];
  readonly quality: WorkspaceQuality;
  private trickleEnabled = false;
  private trickleTarget = false;
  private target?: string;
  private lastNetworkChange?: number;
  private lastFastRecovery?: number;
  private outgoing?: Peer;
  private mobileViewer = false;

  setMobileViewer(enabled: boolean) {
    if (this.mobileViewer === enabled) return;
    this.mobileViewer = enabled;
    if (this.outgoing?.ready) this.send(this.outgoing, { type: "viewer", mobile: enabled });
  }
  private incoming = new Map<string, Peer>();
  private journals = new Map<string, Journal>();
  private retry?: ReturnType<typeof setTimeout>;
  private failures = 0;
  private retryGathered = false;
  private readonly failedIncoming = new Map<string, number>();

  constructor(options: Options) {
    this.options = options;
    this.quality = new WorkspaceQuality(options.signal);
  }

  configure(welcome: Fields) {
    this.reset();
    const capabilities = Array.isArray(welcome.capabilities) ? welcome.capabilities : [];
    this.quality.configure(capabilities.includes(METRICS_CAPABILITY), capabilities.includes(METHOD_METRICS_CAPABILITY),
      capabilities.includes(ICE_DIAGNOSTICS_CAPABILITY));
    this.trickleEnabled = capabilities.includes(TRICKLE_CAPABILITY);
    if (Array.isArray(welcome.capabilities) && welcome.capabilities.includes(PEER_CAPABILITY)
        && Array.isArray(welcome.workspaceIceServers)) {
      this.ice = welcome.workspaceIceServers.filter((v): v is string => typeof v === "string" && v.startsWith("stun:"));
    }
  }

  reset() {
    this.quality.flush();
    this.quality.configure(false);
    this.trickleEnabled = false;
    this.lastNetworkChange = undefined;
    this.lastFastRecovery = undefined;
    this.ice = undefined;
    this.suspend();
  }

  suspend() {
    this.select();
    this.stopServing();
    for (const journal of this.journals.values()) clearTimeout(journal.expiry);
    this.journals.clear();
  }

  stopServing() {
    for (const peer of this.incoming.values()) this.drop(peer, false);
    this.failedIncoming.clear();
  }

  select(device?: Device) {
    const next = this.ice && this.options.allowed() && device?.online
      && device.capabilities?.supportedFeatures?.includes(PEER_CAPABILITY) ? device.deviceId : undefined;
    const trickle = !!next && this.trickleEnabled && !!device?.capabilities?.supportedFeatures?.includes(TRICKLE_CAPABILITY);
    if (next === this.target && trickle === this.trickleTarget) return;
    this.quality.leaveTarget();
    this.trickleTarget = trickle;
    this.target = next;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.failures = 0;
    this.retryGathered = false;
    if (this.outgoing) this.drop(this.outgoing, true, "cancelled");
    if (next) this.schedule(0);
  }

  get watchingNetwork() { return !!this.target || this.incoming.size > 0; }

  // An address change should end backoff, but never tear down a healthy path
  // on the basis of a network hint alone (e.g. a change in effective speed).
  networkChanged() {
    if (!this.ice || !this.options.allowed()) return;
    const now = Date.now();
    if (this.lastNetworkChange !== undefined && now - this.lastNetworkChange < 1_000) return;
    this.lastNetworkChange = now;
    for (const peer of this.incoming.values()) {
      if (peer.ready) peer.link.checkPath?.();
    }
    if (!this.target) return;
    this.failures = 0;
    this.retryGathered = false;
    if (this.outgoing?.ready) {
      this.outgoing.link.checkPath?.();
      return;
    }
    if (this.outgoing) this.drop(this.outgoing, true, "cancelled");
    clearTimeout(this.retry);
    this.retry = undefined;
    this.schedule(150);
  }

  isDirect(deviceId: string) {
    return this.outgoing?.device === deviceId && this.outgoing.ready && this.active(this.outgoing);
  }

  private schedule(delay: number) {
    if (!this.target || this.retry || !this.ice) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      if (!this.target || this.outgoing || !this.options.allowed()) return;
      this.connect(this.target);
    }, delay);
    detach(this.retry);
  }

  private active(peer: Peer) {
    return (peer.caller ? this.outgoing : this.incoming.get(peer.id)) === peer
      && this.options.allowed() && Date.now() < peer.deadline;
  }

  private signal(peer: Peer, kind: string, sdp?: string) {
    return this.options.signal({ type: "workspace:peer", sessionId: peer.id, targetDeviceId: peer.device,
      kind, ...(sdp ? { sdp, ...(peer.trickle ? { trickle: true } : {}) } : {}) });
  }

  private candidate(peer: Peer, candidate: string) {
    if (!this.active(peer) || !peer.trickle || !validCandidate(candidate)) return;
    if (!peer.descriptionSent) {
      if (peer.localCandidates.length < 64) peer.localCandidates.push(candidate);
      return;
    }
    if (!this.options.signal({ type: "workspace:peer", sessionId: peer.id,
      targetDeviceId: peer.device, kind: "candidate", candidate })) peer.candidateSignalLost = true;
  }

  private drop(peer: Peer, notify = true, reason: PeerFailure | "cancelled" = "channel_closed") {
    if (peer.caller) {
      if (this.outgoing !== peer) return;
      this.outgoing = undefined;
    } else {
      if (!this.incoming.delete(peer.id)) return;
      // Only a failed, already authorized trickle negotiation can enable a
      // passive TCP candidate on the same viewer's next full-ICE offer.
      if (!peer.ready && peer.trickle) {
        if (this.failedIncoming.size >= 8) this.failedIncoming.delete(this.failedIncoming.keys().next().value!);
        this.failedIncoming.set(peer.device, Date.now());
      }
      const journal = this.journals.get(peer.receiptKey);
      if (journal) {
        journal.expiry = setTimeout(() => this.journals.delete(peer.receiptKey), 90_000);
        detach(journal.expiry);
      }
    }
    clearTimeout(peer.timer);
    clearInterval(peer.renewal);
    if (notify) this.signal(peer, "close");
    peer.link.close();
    for (const request of peer.pending.values()) request.finish();
    if (peer.caller && this.target === peer.device && reason !== "cancelled" && this.options.allowed()) {
      if (peer.ready) this.quality.fallback();
      else this.quality.failed(reason, peer.candidateSignalLost ? "unknown" : peer.link.iceCandidates?.());
      // A failed active path on a changed network should recover without waiting
      // for the previous backoff, with the relay available throughout.
      const now = Date.now();
      const changed = this.lastNetworkChange !== undefined && now - this.lastNetworkChange < 4_000;
      const failures = this.failures++;
      this.retryGathered = !peer.ready && peer.trickle;
      // Give an established route one fast recovery attempt. A flapping
      // connection must not cause a burst of offers or hold up the relay.
      const fast = (peer.ready || changed) && failures === 0
        && (this.lastFastRecovery === undefined || now - this.lastFastRecovery >= 30_000);
      if (fast) this.lastFastRecovery = now;
      const retry = this.retryGathered && failures === 0 ? 1_000 : Math.min(120_000, 4_000 * 2 ** Math.min(5, failures));
      this.schedule(fast ? (changed ? 250 : 1000) : retry);
      // A delta can be in flight on the failed channel. Fetch authoritative
      // state once over the still-connected relay, without changing the selection.
      if (peer.ready && this.options.allowed()) this.options.refresh(peer.device);
    }
  }

  private arm(peer: Peer, ms: number) {
    clearTimeout(peer.timer);
    peer.deadline = Date.now() + ms;
    peer.timer = setTimeout(() => this.drop(peer), ms);
    detach(peer.timer);
  }

  private connect(device: string, offer?: { id: string; sdp: string; trickle: boolean }) {
    if (!this.ice || !this.options.allowed()) return;
    let peer: Peer | undefined;
    try {
      const id = offer?.id ?? crypto.randomUUID();
      const trickle = offer ? offer.trickle : this.trickleTarget && !this.retryGathered;
      const started = Date.now();
      const failed = offer ? this.failedIncoming.get(device) : undefined;
      if (offer) this.failedIncoming.delete(device);
      const iceTcp = offer
        ? !trickle && failed !== undefined && started - failed < 60_000 ? "passive" : undefined
        : this.retryGathered ? "active" : undefined;
      const link = this.options.create({
        iceServers: this.ice, iceTcp,
        onOpen: () => {
          if (peer && this.active(peer) && peer.caller) this.send(peer, {
            type: "hello", mobile: this.mobileViewer, ...(peer.link.sendBinary ? { artifactBinary: 1, attachmentBinary: 1 } : {}),
          });
        },
        onMessage: data => { if (peer && this.active(peer)) this.receive(peer, data); },
        onBinary: data => { if (peer && this.active(peer)) this.receiveBinary(peer, data); },
        ...(trickle ? { onCandidate: (candidate: string) => { if (peer) this.candidate(peer, candidate); } } : {}),
        onClose: reason => { if (peer) this.drop(peer, true, reason); },
      });
      const current: Peer = {
        started, trickle, descriptionSent: false, localCandidates: [], receivedCandidates: 0,
        id, link, device, caller: !offer, ready: false, receiptKey: "", running: 0, uploading: 0, sequence: 0,
        deadline: Date.now() + 25_000, pending: new Map(),
        timer: setTimeout(() => this.drop(current, true, "timeout"), 25_000),
      };
      peer = current;
      detach(current.timer);
      if (offer) this.incoming.set(id, current);
      else this.outgoing = current;
      const sdp = offer ? link.answer(offer.sdp) : link.offer();
      void sdp.then(value => {
        if (!this.active(current) || !this.signal(current, offer ? "answer" : "offer", value)) {
          this.drop(current, true, "signaling");
          return;
        }
        current.descriptionSent = true;
        for (const candidate of current.localCandidates.splice(0)) this.candidate(current, candidate);
      }).catch(() => this.drop(current, true, "negotiation"));
    } catch {
      if (peer) this.drop(peer, true, "negotiation");
      else if (!offer) {
        this.quality.failed("negotiation");
        this.schedule(120_000);
      }
    }
  }

  handleSignal(msg: Fields) {
    if (!this.ice || !this.options.allowed() || msg.type !== "workspace:peer") return;
    const { sourceDeviceId: device, sessionId: id, sdp, kind } = msg;
    if (typeof device !== "string" || !device || typeof id !== "string" || !uuid.test(id)) return;
    if (kind === "offer") {
      if (!this.options.execute || this.incoming.size >= 8 || this.incoming.has(id)
          || this.outgoing?.id === id || typeof sdp !== "string" || !sdp) return;
      this.connect(device, { id, sdp, trickle: this.trickleEnabled && msg.trickle === true });
      return;
    }
    const peer = this.outgoing?.id === id ? this.outgoing : this.incoming.get(id);
    if (!peer || peer.device !== device) return;
    if (kind === "close" || !this.active(peer)) this.drop(peer, false, "signaling");
    else if (kind === "candidate" && peer.trickle && validCandidate(msg.candidate) && peer.receivedCandidates < 64) {
      peer.receivedCandidates++;
      void peer.link.addCandidate?.(msg.candidate).catch(() => { /* Ignore an unusable path. */ });
    }
    else if (kind === "renew" && peer.ready) this.arm(peer, leaseMs);
    else if (kind === "answer" && peer.caller && !peer.ready && typeof sdp === "string") {
      // An answer proves signaling works. Give the first UDP path enough time
      // for STUN/mDNS. If it stalls, retry with fresh sockets and inline ICE
      // without making a relay RPC wait for either negotiation.
      if (peer.trickle && !this.failures && peer.deadline - Date.now() > 12_000) {
        clearTimeout(peer.timer);
        peer.deadline = Date.now() + 12_000;
        peer.timer = setTimeout(() => this.drop(peer, true, "timeout"), 12_000);
        detach(peer.timer);
      }
      void peer.link.accept(sdp).catch(() => this.drop(peer, true, "negotiation"));
    }
  }

  private send(peer: Peer, msg: Fields) {
    if (!this.active(peer)) return false;
    try {
      const packet = peer.attachmentBinary && peer.caller ? packUpload(msg) : undefined;
      const wire = packet ?? JSON.stringify(msg);
      if (typeof wire === "string" ? peer.link.send(wire) : peer.link.sendBinary?.(wire)) {
        if (peer.caller && msg.type === "call") this.quality.traffic("directBytes",
          typeof wire === "string" ? wire : wire.byteLength, msg.method, true);
        return true;
      }
    } catch { /* The relay can still serve this request. */ }
    this.drop(peer);
    return false;
  }

  private receiveBinary(peer: Peer, data: Uint8Array) {
    if (!peer.ready || !peer.caller || !peer.artifactBinary) return this.drop(peer);
    const reply = unpackArtifactReply(data);
    if (!reply) return this.drop(peer);
    const request = peer.pending.get(reply.id);
    this.quality.traffic("directBytes", data.byteLength, "artifact_read");
    if (!request) return; // Late reply after the caller already switched to the relay.
    const { offset, artifact, bytes } = reply.result;
    const args = request.binary;
    if (!args || offset !== (args.offset ?? 0) || (typeof args.length === "number" && bytes.length > args.length)
        || (artifact?.id !== undefined && artifact.id !== args.id)) return this.drop(peer);
    request.finish({ ok: true, result: reply.result });
  }

  private receive(peer: Peer, data: string) {
    let msg: unknown;
    try { msg = JSON.parse(data); } catch { return; }
    if (!isObject(msg)) return;
    if (!peer.ready) {
      if (peer.caller && msg.type === "ready" && typeof msg.key === "string" && uuid.test(msg.key)) {
        peer.receiptKey = msg.key;
        peer.artifactBinary = msg.artifactBinary === 1 && !!peer.link.sendBinary;
        peer.attachmentBinary = msg.attachmentBinary === 1 && !!peer.link.sendBinary;
        this.failures = 0;
        this.quality.connected(peer.started);
        peer.renewal = setInterval(() => {
          if (!this.active(peer) || !this.signal(peer, "renew")) this.drop(peer);
        }, 20_000);
        detach(peer.renewal);
      } else if (!peer.caller && msg.type === "hello" && this.journals.size < 32) {
        peer.receiptKey = crypto.randomUUID();
        peer.mobileViewer = msg.mobile === true;
        peer.artifactBinary = msg.artifactBinary === 1 && !!peer.link.sendBinary;
        peer.attachmentBinary = msg.attachmentBinary === 1 && !!peer.link.acceptUploads;
        if (peer.attachmentBinary) peer.link.acceptUploads?.(parts => {
          if (!peer.ready || !this.active(peer)) return this.drop(peer);
          const call = unpackUpload(parts);
          if (!call) return this.drop(peer);
          this.receiveCall(peer, call);
        });
        this.journals.set(peer.receiptKey, { peerId: peer.id, lastWrite: 0, results: new Map() });
        if (!this.send(peer, { type: "ready", key: peer.receiptKey, ...(peer.artifactBinary ? { artifactBinary: 1 } : {}),
          ...(peer.attachmentBinary ? { attachmentBinary: 1 } : {}) })) return;
      } else return;
      peer.ready = true;
      this.arm(peer, leaseMs);
      return;
    }
    if (peer.caller) {
      if (msg.type === "event") this.quality.traffic("directBytes", data, "event", true);
      if (msg.type === "reply") this.quality.traffic("directBytes", data,
        typeof msg.id === "number" ? peer.pending.get(msg.id)?.method : undefined);
      if (msg.type === "event" && typeof msg.event === "string" && liveEvents.has(msg.event)) {
        this.options.event({ type: "rpc:event", sourceDeviceId: peer.device, event: msg.event, payload: msg.payload });
      } else if (msg.type === "reply" && typeof msg.id === "number" && typeof msg.ok === "boolean") {
        peer.pending.get(msg.id)?.finish(msg.ok ? { ok: true, result: msg.result }
          : { ok: false, error: String(msg.error || uncertain) });
      }
      return;
    }
    if (msg.type === "viewer") {
      peer.mobileViewer = msg.mobile === true;
      return;
    }
    if (msg.type === "ack" && typeof msg.id === "number") {
      this.journals.get(peer.receiptKey)?.results.delete(msg.id);
      return;
    }
    this.receiveCall(peer, msg);
  }

  private receiveCall(peer: Peer, msg: Fields) {
    if (msg.type !== "call" || typeof msg.id !== "number" || !Number.isSafeInteger(msg.id) || msg.id <= peer.sequence
        || !isObject(msg.args) || typeof msg.method !== "string" || !this.options.execute
        || (!reads.has(msg.method) && !writes.has(msg.method))) return;
    const { id, method, args } = msg;
    const journal = this.journals.get(peer.receiptKey);
    if (!journal || peer.running >= maxPending) return this.drop(peer);
    peer.sequence = id;
    peer.running++;
    const result = this.execute(peer, id, method, args);
    if (writes.has(method)) {
      journal.lastWrite = id;
      journal.results.set(id, result);
      // Never re-execute an evicted write. Its sequence remains below lastWrite.
      if (journal.results.size > 64) journal.results.delete(journal.results.keys().next().value!);
    }
    void result.then(reply => {
      peer.running--;
      if (method === "artifact_read" && peer.artifactBinary && msg.artifactBinary === 1 && reply.ok && isObject(reply.result)) {
        if (!this.active(peer)) return;
        const packet = packArtifactReply(id, reply.result);
        if (packet) {
          try { if (peer.link.sendBinary?.(packet)) return; } catch { /* Retry this read on the relay. */ }
          return this.drop(peer);
        }
      }
      this.send(peer, { type: "reply", id, ...reply });
    });
  }

  private async execute(peer: Peer, id: number, method: string, args: Fields): Promise<Reply> {
    try {
      const result = await this.options.execute!(peer.device, peer.id + "-" + id, method, args);
      if (method === "channel_workspace_bundle" && isObject(result)) {
        return { ok: true, result: { ...result, workspaceOffline: false } };
      }
      return { ok: true, result };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  // This is reached only via a targeted, authorized relay RPC. Close the
  // ordered channel before certifying absence so late requests cannot execute.
  async receipt(args: Fields) {
    const { key, id } = args;
    const journal = typeof key === "string" && this.journals.get(key);
    if (!journal || typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) throw new Error(uncertain);
    const peer = this.incoming.get(journal.peerId);
    if (peer && peer.receiptKey === key) this.drop(peer);
    if (id > journal.lastWrite) return { absent: true };
    const result = journal.results.get(id);
    if (!result) throw new Error(uncertain);
    return await result;
  }

  /** Return undefined synchronously until ready. Never block relay on negotiation. */
  request(device: string, method: string, args: Fields, relay: Relay): Promise<unknown> | undefined {
    const peer = this.outgoing;
    if (!peer || !this.isDirect(device) || peer.pending.size >= maxPending || (!reads.has(method) && !writes.has(method))) return;
    // A large ordered upload must not hold up stop actions or refreshes.
    if (peer.uploading) return;
    const id = ++peer.sequence;
    const binary = method === "artifact_read" && args.binary === true && peer.artifactBinary;
    if (method === "artifact_read" && "binary" in args) {
      // Keep the opt-in local to this negotiated channel, away from legacy RPCs.
      args = { ...args };
      delete args.binary;
    }
    const uploading = Array.isArray(args.attachments) && args.attachments.some(a => typeof a?.base64 === "string" && a.base64.length > 88_000);
    if (uploading) peer.uploading++;
    const transfer = method === "artifact_read" || method === "workspace_file_read" || method === "run_tool_image_read"
      || (Array.isArray(args.attachments) && args.attachments.length > 0);
    const timeout = transfer ? 120_000 : reads.has(method) ? 8_000 : 25_000;
    const response = new Promise<Reply | undefined>(resolve => {
      const timer = setTimeout(() => {
        // One slow read is not proof the link is down. Fall back for that
        // read alone. The transport detects silent peers independently.
        if (reads.has(method)) peer.pending.get(id)?.finish();
        else this.drop(peer);
      }, timeout);
      detach(timer);
      peer.pending.set(id, { method, binary: binary ? args : undefined, finish: reply => {
        clearTimeout(timer);
        if (uploading) peer.uploading--;
        peer.pending.delete(id);
        peer.link.setAwaitingReply?.(peer.pending.size > 0 && !peer.uploading);
        resolve(reply);
      } });
    });
    peer.link.setAwaitingReply?.(!peer.uploading);
    if (!this.send(peer, { type: "call", id, method, args, ...(binary ? { artifactBinary: 1 } : {}) })) {
      peer.pending.get(id)?.finish();
      // A send can throw after partially enqueueing. Ask for a receipt
      // before replaying any potentially accepted mutation.
      if (reads.has(method)) return;
    }
    return response.then(async reply => {
      if (reply) {
        if (writes.has(method)) this.send(peer, { type: "ack", id });
        return unpack(reply);
      }
      if (reads.has(method)) return relay(method, args);
      // Only a positive absence receipt from this exact host process permits replay.
      const checked = await relay(RECEIPT_METHOD, { key: peer.receiptKey, id });
      if (isObject(checked) && checked.absent === true) return relay(method, args);
      if (!isObject(checked) || typeof checked.ok !== "boolean") throw new Error(uncertain);
      return unpack(checked as Reply);
    });
  }

  // With multiple tabs (possibly old clients) keep the existing broadcast so
  // no viewer misses an event or renders a delta twice.
  publish(viewers: number, event: string, payload: unknown): boolean {
    if (viewers !== 1 || this.incoming.size !== 1) return false;
    const peer = this.incoming.values().next().value!;
    if (!peer.ready) return false;
    // The mobile shell consumes snapshot notifications only. Acknowledge locally
    // so unused cumulative text is not routed back over the relay.
    if (peer.mobileViewer && event === "agent-delta") return true;
    if (event === "agent-event") {
      event = "conversation-updated";
      payload = isObject(payload) && typeof payload.channelId === "string" ? { channelId: payload.channelId } : {};
    }
    return liveEvents.has(event) && this.send(peer, { type: "event", event, payload });
  }
}
