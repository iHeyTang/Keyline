export interface RtcLink {
  offer(): Promise<string>;
  answer(sdp: string): Promise<string>;
  accept(sdp: string): Promise<void>;
  send(data: string): boolean;
  setAwaitingReply?(waiting: boolean): void;
  close(): void;
}

export type RtcFactory = (options: {
  iceServers: string[];
  onOpen: () => void;
  onClose: () => void;
  onMessage: (data: string) => void;
}) => RtcLink;

// The W3C subset shared by browser WebRTC and werift. Both ends negotiate
// stream 0 in advance so no additional channel or media stream is needed.
interface Channel {
  readonly readyState: string;
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  send(data: string): void;
  addEventListener(event: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(event: "open" | "close" | "error" | "bufferedamountlow", listener: () => void): void;
}

interface Peer {
  readonly localDescription: { sdp: string } | null;
  readonly iceGatheringState: string;
  readonly connectionState: string;
  createDataChannel(label: string, options: { ordered: true; negotiated: true; id: number }): Channel;
  setLocalDescription(): Promise<unknown>;
  setRemoteDescription(description: { type: "offer" | "answer"; sdp: string }): Promise<unknown>;
  addEventListener(event: "icegatheringstatechange" | "connectionstatechange" | "datachannel", listener: () => void): void;
  close(): void | Promise<void>;
}

const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
const MAX_QUEUE_BYTES = 48 * 1024 * 1024;
const HIGH_WATER = 256 * 1024;
const CHUNK_CHARS = 4096; // Even worst-case UTF-8 stays below 16 KiB.
const encoder = new TextEncoder();

function validateSdp(sdp: string) {
  if (typeof sdp !== "string" || sdp.length > 64 * 1024 || !/^a=candidate:/m.test(sdp) ||
      sdp.match(/^m=/gm)?.length !== 1 || !/^m=application \d+ UDP\/DTLS\/SCTP webrtc-datachannel\r?$/m.test(sdp)) {
    throw new Error("Invalid workspace RTC description");
  }
}

export function createRtcFactory(createPeer: (iceServers: { urls: string }[]) => Promise<Peer>): RtcFactory {
  return ({ iceServers, onOpen, onClose, onMessage }) => {
    let peer: Peer | undefined;
    let channel: Channel | undefined;
    let started = false;
    let awaitingAnswer = false;
    let closed = false;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let probe: ReturnType<typeof setInterval> | undefined;
    let lastResponse = 0;
    let lastReceived = 0;
    let finishGathering: (() => void) | undefined;
    const outgoing: { text: string; offset: number; bytes: number }[] = [];
    let queuedBytes = 0;
    const incoming: string[] = [];
    let incomingBytes = 0;

    function close() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      clearInterval(probe);
      finishGathering?.();
      outgoing.length = incoming.length = 0;
      channel = undefined;
      if (peer) void Promise.resolve(peer.close()).catch(() => {});
      peer = undefined;
      onClose();
    }

    // Reliable ordered delivery lets us use one reassembly buffer. '+' continues
    // a message, '=' terminates it. Heartbeats can interleave the fragments.
    function flush() {
      try {
        while (channel && outgoing.length && channel.bufferedAmount < HIGH_WATER) {
          const item = outgoing[0];
          let end = Math.min(item.offset + CHUNK_CHARS, item.text.length);
          // Sending a split surrogate pair would replace both halves with U+FFFD.
          if (end < item.text.length && /[\uD800-\uDBFF]/.test(item.text[end - 1])) end--;
          const done = end === item.text.length;
          channel.send((done ? "=" : "+") + item.text.slice(item.offset, end));
          item.offset = end;
          if (done) {
            queuedBytes -= item.bytes;
            outgoing.shift();
          }
        }
      } catch { close(); }
    }

    function send(text: string) {
      if (closed || channel?.readyState !== "open" || typeof text !== "string" ||
          text.length > MAX_MESSAGE_BYTES || outgoing.length >= 1024) return false;
      const bytes = encoder.encode(text).byteLength;
      if (bytes > MAX_MESSAGE_BYTES || queuedBytes + bytes > MAX_QUEUE_BYTES) return false;
      outgoing.push({ text, offset: 0, bytes });
      queuedBytes += bytes;
      flush();
      return !closed;
    }

    function control(frame: "?" | "!") {
      if (!channel || channel.bufferedAmount > HIGH_WATER + 16 * 1024) return;
      try { channel.send(frame); } catch { close(); }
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
        if (!channel || outgoing.length || incoming.length || channel.bufferedAmount > 64 * 1024) {
          lastResponse = Date.now();
        } else if (Date.now() - lastResponse >= 1_600) close();
        else control("?");
      }, 400);
    }

    function receive({ data }: { data: unknown }) {
      if (closed) return;
      lastReceived = Date.now();
      if (data === "?") return control("!");
      lastResponse = lastReceived;
      if (data === "!") return;
      if (typeof data !== "string" || data.length > CHUNK_CHARS + 1 ||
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
        if (offer !== undefined) validateSdp(offer);
        const pc = await createPeer(iceServers.filter(url => /^stun:(?:[\w.-]+|\[[\da-f:.]+\])(?::\d{1,5})?$/i.test(url))
          .map(urls => ({ urls })));
        if (closed) {
          await pc.close();
          throw new Error("Workspace RTC link closed");
        }
        peer = pc;
        pc.addEventListener("connectionstatechange", () => {
          if (pc.connectionState === "failed" || pc.connectionState === "closed") close();
        });
        pc.addEventListener("datachannel", close);
        channel = pc.createDataChannel("keyline-workspace-v1", { ordered: true, negotiated: true, id: 0 });
        channel.bufferedAmountLowThreshold = HIGH_WATER / 2;
        channel.addEventListener("bufferedamountlow", flush);
        channel.addEventListener("error", close);
        channel.addEventListener("close", close);
        channel.addEventListener("message", receive);
        channel.addEventListener("open", () => {
          if (closed) return;
          lastReceived = Date.now();
          heartbeat = setInterval(() => {
            if (Date.now() - lastReceived >= 8_000) close();
            else control("?");
          }, 2_000);
          onOpen();
        });

        if (offer !== undefined) await pc.setRemoteDescription({ type: "offer", sdp: offer });
        await pc.setLocalDescription();
        // Non-trickle signaling. If a STUN server is unreachable, still try
        // gathered host candidates instead of waiting for the browser timeout.
        if (!closed && pc.iceGatheringState !== "complete") {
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
        const sdp = pc.localDescription?.sdp ?? "";
        validateSdp(sdp);
        awaitingAnswer = offer === undefined;
        return sdp;
      } catch (error) {
        close();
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
          validateSdp(sdp);
          await peer.setRemoteDescription({ type: "answer", sdp });
        } catch (error) {
          close();
          throw error;
        }
      },
      send,
      setAwaitingReply,
      close,
    };
  };
}
