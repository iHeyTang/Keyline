import { MAX_ARTIFACT_PACKET } from "./workspace-artifact.ts";
import { MAX_UPLOAD_PACKET } from "./workspace-upload.ts";
import { IceObservation, type IceCandidates } from "./workspace-quality.ts";

export type RtcCloseReason = "ice_failed" | "channel_closed" | "heartbeat" | "negotiation";

export interface RtcLink {
  offer(): Promise<string>;
  answer(sdp: string): Promise<string>;
  accept(sdp: string): Promise<void>;
  addCandidate?(candidate: string): Promise<void>;
  iceCandidates?(): IceCandidates;
  send(data: string): boolean;
  sendBinary?(data: Uint8Array): boolean;
  acceptUploads?(receive: (parts: Uint8Array[]) => void): void;
  checkPath?(): void;
  setAwaitingReply?(waiting: boolean): void;
  close(): void;
}

export type RtcFactory = (options: {
  iceServers: string[];
  iceTcp?: "active" | "passive";
  onCandidate?: (candidate: string) => void;
  onOpen: () => void;
  onClose: (reason?: RtcCloseReason) => void;
  onMessage: (data: string) => void;
  onBinary?: (data: Uint8Array) => void;
}) => RtcLink;

// The W3C subset shared by browser WebRTC and werift. Both ends negotiate
// stream 0 in advance so no additional channel or media stream is needed.
interface Channel {
  readonly readyState: string;
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  binaryType: string;
  send(data: string | Uint8Array): void;
  addEventListener(event: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(event: "open" | "close" | "error" | "bufferedamountlow", listener: () => void): void;
}

interface Peer {
  readonly localDescription: { sdp: string } | null;
  readonly iceGatheringState: string;
  readonly connectionState: string;
  readonly iceConnectionState: string;
  createDataChannel(label: string, options: { ordered: true; negotiated: true; id: number }): Channel;
  setLocalDescription(): Promise<unknown>;
  setRemoteDescription(description: { type: "offer" | "answer"; sdp: string }): Promise<unknown>;
  addIceCandidate(candidate: { candidate: string; sdpMLineIndex: number }): Promise<void>;
  addEventListener(event: "icecandidate", listener: (event: { candidate?: { candidate: string } | null }) => void): void;
  addEventListener(event: "icegatheringstatechange" | "iceconnectionstatechange" | "connectionstatechange" | "datachannel", listener: () => void): void;
  close(): void | Promise<void>;
}

const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
const MAX_QUEUE_BYTES = 48 * 1024 * 1024;
const HIGH_WATER = 256 * 1024;
const CHUNK_CHARS = 4096; // Even worst-case UTF-8 stays below 16 KiB.
const BINARY_CHUNK = 16 * 1024 - 1; // First byte is 1 (more) or 0 (last).
const encoder = new TextEncoder();

function validateSdp(sdp: string, trickle: boolean) {
  if (typeof sdp !== "string" || sdp.length > 64 * 1024 || (!trickle && !/^a=candidate:/m.test(sdp)) ||
      sdp.match(/^m=/gm)?.length !== 1 || !/^m=application \d+ UDP\/DTLS\/SCTP webrtc-datachannel\r?$/m.test(sdp)) {
    throw new Error("Invalid workspace RTC description");
  }
}

// Full-ICE fallback can add two TCP candidates per NIC. Limit the advertised
// TCP routes without crowding UDP and STUN routes out on multi-homed hosts.
function directDescription(sdp: string) {
  if (typeof sdp !== "string" || sdp.length > 64 * 1024) throw new Error("Invalid workspace RTC description");
  const seen = new Set<string>();
  let passive = 0, active = 0;
  return sdp.replace(/^a=candidate:[^\r\n]*\r?\n?/gmi, line => {
    if (line.length > 1028 || seen.size >= 64 || seen.has(line) || / typ relay\b/i.test(line)) return "";
    if (/ 1 tcp /i.test(line)) {
      if (/ tcptype passive\b/i.test(line) ? ++passive > 8 : ++active > 8) return "";
    }
    seen.add(line);
    return line;
  });
}

function rememberCandidate(seen: Set<string>, candidate: unknown): candidate is string {
  if (typeof candidate !== "string" || candidate.length > 1024 || seen.size >= 64 || seen.has(candidate) ||
      /[\r\n\0]/.test(candidate) || !/^candidate:\S+ 1 (udp|tcp) \d+ \S+ \d+ typ (host|srflx|prflx)\b/i.test(candidate)) return false;
  seen.add(candidate);
  return true;
}

function stunServers(urls: string[]) {
  const servers = new Set<string>();
  for (const url of urls) {
    const match = /^stun:([\w.-]+|\[[\da-f:.]+\])(?::(\d{1,5}))?$/i.exec(url);
    if (!match || (match[2] && (+match[2] < 1 || +match[2] > 65535))) continue;
    if (match[1].startsWith("[")) {
      try { new URL("http://" + match[1]); } catch { continue; }
    }
    servers.add(url.toLowerCase());
  }
  return Array.from(servers, urls => ({ urls }));
}

export function createRtcFactory(createPeer: (iceServers: { urls: string }[], iceTcp?: "active" | "passive") => Promise<Peer>): RtcFactory {
  return ({ iceServers, iceTcp, onOpen, onClose, onMessage, onBinary, onCandidate }) => {
    let peer: Peer | undefined;
    let channel: Channel | undefined;
    let started = false;
    let awaitingAnswer = false;
    let closed = false;
    const localCandidates = new Set<string>();
    const remoteCandidates = new Set<string>();
    const localIce = new IceObservation();
    const remoteIce = new IceObservation();
    let gathered = false;
    let localReady = false;
    let remoteReady = false;
    let candidateTimer: ReturnType<typeof setTimeout> | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let probe: ReturnType<typeof setInterval> | undefined;
    let pathProbe: ReturnType<typeof setTimeout> | undefined;
    let lastResponse = 0;
    let lastReceived = 0;
    let finishGathering: (() => void) | undefined;
    const outgoing: { data: string | Uint8Array; offset: number; bytes: number }[] = [];
    let queuedBytes = 0;
    const incoming: string[] = [];
    const fragments: Uint8Array[] = [];
    let receiveUpload: ((parts: Uint8Array[]) => void) | undefined;
    let incomingBytes = 0;

    function close(reason: RtcCloseReason = "channel_closed") {
      if (closed) return;
      closed = true;
      if (onCandidate && peer?.iceGatheringState === "complete") gathered = true;
      clearTimeout(candidateTimer);
      clearTimeout(pathProbe);
      localCandidates.clear();
      remoteCandidates.clear();
      clearInterval(heartbeat);
      clearInterval(probe);
      finishGathering?.();
      outgoing.length = incoming.length = fragments.length = 0;
      receiveUpload = undefined;
      channel = undefined;
      if (peer) void Promise.resolve(peer.close()).catch(() => {});
      peer = undefined;
      onClose(reason);
    }

    async function applyCandidate(candidate: string) {
      // There is exactly one application m-line. A stale or unsupported
      // candidate must not prevent the remaining routes from being checked.
      try { await peer?.addIceCandidate({ candidate, sdpMLineIndex: 0 }); } catch { /* try other candidates */ }
    }

    async function addCandidate(candidate: string) {
      if (closed || !onCandidate || !rememberCandidate(remoteCandidates, candidate)) return;
      remoteIce.candidate(candidate);
      if (remoteReady) await applyCandidate(candidate);
    }

    function emitCandidate(candidate: string) {
      localIce.candidate(candidate);
      try { onCandidate?.(candidate); } catch { /* Other routes may already be viable. */ }
    }

    async function setRemote(pc: Peer, type: "offer" | "answer", sdp: string) {
      await pc.setRemoteDescription({ type, sdp });
      if (closed) throw new Error("Workspace RTC link closed");
      remoteReady = true;
      remoteIce.description(sdp);
      for (const candidate of remoteCandidates) void applyCandidate(candidate);
    }

    // Reliable ordered delivery lets us use one reassembly buffer. '+' continues
    // a message, '=' terminates it. Heartbeats can interleave the fragments.
    function flush() {
      try {
        while (channel && outgoing.length && channel.bufferedAmount < HIGH_WATER) {
          const item = outgoing[0];
          const { data, offset } = item;
          const text = typeof data === "string";
          let end = Math.min(offset + (text ? CHUNK_CHARS : BINARY_CHUNK), data.length);
          // Sending a split surrogate pair would replace both halves with U+FFFD.
          if (text && end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1])) end--;
          const done = end === data.length;
          if (text) channel.send((done ? "=" : "+") + data.slice(offset, end));
          else {
            const frame = new Uint8Array(1 + end - offset);
            frame[0] = done ? 0 : 1;
            frame.set(data.subarray(offset, end), 1);
            channel.send(frame);
          }
          item.offset = end;
          if (done) {
            queuedBytes -= item.bytes;
            outgoing.shift();
          }
        }
      } catch { close(); }
    }

    function enqueue(data: string | Uint8Array) {
      if (closed || channel?.readyState !== "open" || data.length > MAX_MESSAGE_BYTES || outgoing.length >= 1024) return false;
      const bytes = typeof data === "string" ? encoder.encode(data).byteLength : data.byteLength;
      if (bytes > MAX_MESSAGE_BYTES || queuedBytes + bytes > MAX_QUEUE_BYTES) return false;
      outgoing.push({ data, offset: 0, bytes });
      queuedBytes += bytes;
      flush();
      return !closed;
    }

    function control(frame: "?" | "!") {
      if (!channel || channel.bufferedAmount > HIGH_WATER + 16 * 1024) return;
      try { channel.send(frame); } catch { close(); }
    }

    function congested() {
      return !channel || outgoing.length > 0 || incoming.length > 0 || fragments.length > 0 || channel.bufferedAmount > 64 * 1024;
    }

    // An OS network change can invalidate an idle route. Coalesce signals
    // and keep this one-shot deadline independent of concurrent RPC lifetimes.
    function checkPath() {
      if (closed || channel?.readyState !== "open" || pathProbe !== undefined || congested()) return;
      pathProbe = setTimeout(() => {
        pathProbe = undefined;
        if (!congested()) close("heartbeat");
      }, 1_600);
      control("?");
    }

    // Probe only while an RPC is pending. Existing v1 peers answer '?' even
    // when the operation itself takes seconds. A peer's own ping alone does
    // not demonstrate that it can still receive our requests.
    function setAwaitingReply(waiting: boolean) {
      if (!waiting || closed) {
        clearInterval(probe);
        probe = undefined;
        return;
      }
      if (probe !== undefined) return;
      lastResponse = Date.now();
      probe = setInterval(() => {
        // Control frames share the same ordered stream as file fragments.
        // While congested, leave failure detection to the regular heartbeat.
        if (congested()) {
          lastResponse = Date.now();
        } else if (Date.now() - lastResponse >= 1_600) close("heartbeat");
        else control("?");
      }, 400);
    }

    function receive({ data }: { data: unknown }) {
      if (closed) return;
      lastReceived = Date.now();
      if (data === "?") return control("!");
      clearTimeout(pathProbe);
      pathProbe = undefined;
      lastResponse = lastReceived;
      if (data === "!") return;
      if (data instanceof ArrayBuffer || data instanceof Uint8Array) {
        const frame = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
        if (!onBinary || incoming.length || frame.length < 2 || frame.length > BINARY_CHUNK + 1 ||
            frame[0] > 1 || (frame[0] === 1 && frame.length !== BINARY_CHUNK + 1)) return close();
        incomingBytes += frame.length - 1;
        if (incomingBytes > (receiveUpload ? MAX_UPLOAD_PACKET : MAX_ARTIFACT_PACKET)) return close();
        fragments.push(frame.subarray(1));
        if (frame[0] === 0) {
          if (receiveUpload) {
            incomingBytes = 0;
            return receiveUpload(fragments.splice(0));
          }
          const packet = new Uint8Array(incomingBytes);
          let offset = 0;
          for (const part of fragments) {
            packet.set(part, offset);
            offset += part.length;
          }
          fragments.length = incomingBytes = 0;
          onBinary(packet);
        }
        return;
      }
      if (fragments.length || typeof data !== "string" || data.length > CHUNK_CHARS + 1 ||
          !(data[0] === "=" || (data[0] === "+" && data.length >= CHUNK_CHARS))) return close();
      const part = data.slice(1);
      incomingBytes += encoder.encode(part).byteLength;
      if (incomingBytes > MAX_MESSAGE_BYTES) return close();
      incoming.push(part);
      if (data[0] === "=") {
        const message = incoming.join("");
        incoming.length = incomingBytes = 0;
        onMessage(message);
      }
    }

    async function start(offer?: string) {
      if (started || closed) throw new Error("Workspace RTC link already used");
      started = true;
      try {
        if (offer !== undefined) {
          offer = directDescription(offer);
          validateSdp(offer, !!onCandidate);
        }
        const pc = await createPeer(stunServers(iceServers), iceTcp);
        if (closed) {
          await pc.close();
          throw new Error("Workspace RTC link closed");
        }
        peer = pc;
        const checkState = () => {
          if (pc.iceConnectionState === "failed" || pc.connectionState === "failed") close("ice_failed");
          else if (pc.connectionState === "closed") close();
          // Safari can change routes without an online or NetworkInformation event.
          else if (pc.iceConnectionState === "disconnected" || pc.connectionState === "disconnected") checkPath();
        };
        pc.addEventListener("connectionstatechange", checkState);
        pc.addEventListener("iceconnectionstatechange", checkState);
        pc.addEventListener("datachannel", () => close());
        if (onCandidate) {
          pc.addEventListener("icecandidate", event => {
            const candidate = event.candidate?.candidate;
            if (closed || !rememberCandidate(localCandidates, candidate)) return;
            if (localReady) emitCandidate(candidate);
          });
        }
        channel = pc.createDataChannel("keyline-workspace-v1", { ordered: true, negotiated: true, id: 0 });
        channel.binaryType = "arraybuffer";
        channel.bufferedAmountLowThreshold = HIGH_WATER / 2;
        channel.addEventListener("bufferedamountlow", flush);
        channel.addEventListener("error", () => close());
        channel.addEventListener("close", () => close());
        channel.addEventListener("message", receive);
        channel.addEventListener("open", () => {
          if (closed) return;
          lastReceived = Date.now();
          heartbeat = setInterval(() => {
            if (pathProbe !== undefined) return;
            if (Date.now() - lastReceived >= 8_000) close("heartbeat");
            else control("?");
          }, 2_000);
          onOpen();
        });

        if (offer !== undefined) await setRemote(pc, "offer", offer);
        await pc.setLocalDescription();
        // Non-trickle signaling. If a STUN server is unreachable, still try
        // gathered host candidates instead of waiting for the browser timeout.
        if (!onCandidate && !closed && pc.iceGatheringState !== "complete") {
          await new Promise<void>(resolve => {
            const timeout = setTimeout(() => finishGathering?.(), 2500);
            finishGathering = () => {
              clearTimeout(timeout);
              finishGathering = undefined;
              resolve();
            };
            pc.addEventListener("icegatheringstatechange", () => {
              if (pc.iceGatheringState === "complete") finishGathering?.();
            });
          });
        }
        if (closed) throw new Error("Workspace RTC link closed");
        const sdp = directDescription(pc.localDescription?.sdp ?? "");
        validateSdp(sdp, !!onCandidate);
        localIce.description(sdp, pc.iceGatheringState === "complete");
        awaitingAnswer = offer === undefined;
        if (onCandidate) {
          // Some engines emit candidates during setLocalDescription. Signal
          // the description first and do not resend its inline candidates.
          candidateTimer = setTimeout(() => {
            localReady = true;
            for (const candidate of localCandidates) {
              if (!sdp.includes("a=" + candidate + "\r\n")) emitCandidate(candidate);
            }
          }, 0);
        }
        return sdp;
      } catch (error) {
        close("negotiation");
        throw error;
      }
    }

    return {
      offer: () => start(),
      answer: sdp => start(sdp),
      async accept(sdp) {
        if (!awaitingAnswer || !peer || closed) throw new Error("Unexpected workspace RTC answer");
        awaitingAnswer = false;
        try {
          sdp = directDescription(sdp);
          validateSdp(sdp, !!onCandidate);
          await setRemote(peer, "answer", sdp);
        } catch (error) {
          close("negotiation");
          throw error;
        }
      },
      addCandidate,
      iceCandidates: () => remoteReady
        ? localIce.compare(remoteIce, gathered || (!!onCandidate && peer?.iceGatheringState === "complete"))
        : "unknown",
      send: text => typeof text === "string" && enqueue(text),
      sendBinary: data => data instanceof Uint8Array && data.length > 0 && data.length <= MAX_UPLOAD_PACKET && enqueue(data),
      acceptUploads: receive => { receiveUpload = receive; },
      checkPath,
      setAwaitingReply,
      close,
    };
  };
}
