// Zero-dependency Protobuf wire codec for Feishu/Lark PBBP2 WebSocket frames.
// Schema (pbbp2.proto):
//   message Frame {
//     uint64 SeqID = 1;
//     uint64 LogID = 2;
//     int32  service = 3;
//     int32  method = 4;            // 0 = control (ping/pong), 1 = data (event/card)
//     repeated Header headers = 5;
//     string payload_encoding = 6;
//     string payload_type = 7;
//     bytes  payload = 8;
//     string LogIDNew = 9;
//   }
//   message Header {
//     string key = 1;
//     string value = 2;
//   }

export interface Pbbp2Header {
  key: string;
  value: string;
}

export interface Pbbp2Frame {
  seqId: bigint;
  logId: bigint;
  service: number;
  method: number;
  headers: Pbbp2Header[];
  payloadEncoding?: string;
  payloadType?: string;
  payload?: Uint8Array;
  logIdNew?: string;
}

export const PBBP2_METHOD_CONTROL = 0;
export const PBBP2_METHOD_DATA = 1;

function encodeVarint(value: bigint): Uint8Array {
  // Handle negative signed int32/int64 as 64-bit two's complement per protobuf wire spec
  let v = value < 0n ? BigInt.asUintN(64, value) : value;
  const out: number[] = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Uint8Array.from(out);
}

function decodeVarint(buf: Uint8Array, offset: number): { value: bigint; next: number } {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos++]!;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result, next: pos };
    shift += 7n;
    if (shift > 70n) throw new Error("PBBP2 varint overflow");
  }
  throw new Error("PBBP2 truncated varint");
}

function writeFieldVarint(parts: Uint8Array[], fieldNum: number, value: bigint) {
  if (value === 0n) return;
  parts.push(encodeVarint(BigInt((fieldNum << 3) | 0)));
  parts.push(encodeVarint(value));
}

function writeFieldBytes(parts: Uint8Array[], fieldNum: number, bytes: Uint8Array) {
  if (bytes.length === 0) return;
  parts.push(encodeVarint(BigInt((fieldNum << 3) | 2)));
  parts.push(encodeVarint(BigInt(bytes.length)));
  parts.push(bytes);
}

function writeFieldString(parts: Uint8Array[], fieldNum: number, value?: string) {
  if (!value) return;
  writeFieldBytes(parts, fieldNum, Buffer.from(value, "utf8"));
}

function encodeHeader(header: Pbbp2Header): Uint8Array {
  const parts: Uint8Array[] = [];
  writeFieldString(parts, 1, header.key);
  writeFieldString(parts, 2, header.value);
  return Buffer.concat(parts);
}

function decodeHeader(buf: Uint8Array): Pbbp2Header {
  let key = "";
  let value = "";
  let pos = 0;
  while (pos < buf.length) {
    const tag = decodeVarint(buf, pos);
    pos = tag.next;
    const fieldNum = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (wireType === 2) {
      const len = decodeVarint(buf, pos);
      pos = len.next;
      const end = pos + Number(len.value);
      if (end > buf.length) throw new Error("PBBP2 truncated header field");
      const slice = buf.subarray(pos, end);
      pos = end;
      if (fieldNum === 1) key = Buffer.from(slice).toString("utf8");
      else if (fieldNum === 2) value = Buffer.from(slice).toString("utf8");
    } else if (wireType === 0) {
      pos = decodeVarint(buf, pos).next;
    } else if (wireType === 1) {
      pos += 8;
    } else if (wireType === 5) {
      pos += 4;
    } else {
      throw new Error(`Unsupported PBBP2 wire type ${wireType}`);
    }
  }
  return { key, value };
}

export function encodePbbp2Frame(frame: Pbbp2Frame): Uint8Array {
  const parts: Uint8Array[] = [];
  writeFieldVarint(parts, 1, frame.seqId);
  writeFieldVarint(parts, 2, frame.logId);
  writeFieldVarint(parts, 3, BigInt(frame.service));
  writeFieldVarint(parts, 4, BigInt(frame.method));
  for (const header of frame.headers) {
    const encoded = encodeHeader(header);
    parts.push(encodeVarint(BigInt((5 << 3) | 2)));
    parts.push(encodeVarint(BigInt(encoded.length)));
    parts.push(encoded);
  }
  writeFieldString(parts, 6, frame.payloadEncoding);
  writeFieldString(parts, 7, frame.payloadType);
  if (frame.payload && frame.payload.length > 0) {
    writeFieldBytes(parts, 8, frame.payload);
  }
  writeFieldString(parts, 9, frame.logIdNew);
  return Buffer.concat(parts);
}

export function decodePbbp2Frame(data: Uint8Array): Pbbp2Frame {
  const frame: Pbbp2Frame = {
    seqId: 0n,
    logId: 0n,
    service: 0,
    method: 0,
    headers: [],
  };
  let pos = 0;
  while (pos < data.length) {
    const tag = decodeVarint(data, pos);
    pos = tag.next;
    const fieldNum = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (wireType === 0) {
      const val = decodeVarint(data, pos);
      pos = val.next;
      if (fieldNum === 1) frame.seqId = val.value;
      else if (fieldNum === 2) frame.logId = val.value;
      else if (fieldNum === 3) frame.service = Number(BigInt.asIntN(32, val.value));
      else if (fieldNum === 4) frame.method = Number(BigInt.asIntN(32, val.value));
    } else if (wireType === 2) {
      const len = decodeVarint(data, pos);
      pos = len.next;
      const end = pos + Number(len.value);
      if (end > data.length) throw new Error("PBBP2 truncated frame field");
      const slice = data.subarray(pos, end);
      pos = end;
      if (fieldNum === 5) frame.headers.push(decodeHeader(slice));
      else if (fieldNum === 6) frame.payloadEncoding = Buffer.from(slice).toString("utf8");
      else if (fieldNum === 7) frame.payloadType = Buffer.from(slice).toString("utf8");
      else if (fieldNum === 8) frame.payload = Uint8Array.from(slice);
      else if (fieldNum === 9) frame.logIdNew = Buffer.from(slice).toString("utf8");
    } else if (wireType === 1) {
      pos += 8;
    } else if (wireType === 5) {
      pos += 4;
    } else {
      throw new Error(`Unsupported PBBP2 wire type ${wireType}`);
    }
  }
  return frame;
}

export function getPbbp2Header(frame: Pbbp2Frame, key: string): string | undefined {
  return frame.headers.find((h) => h.key === key)?.value;
}

/** Reassembles chunked Feishu WS data payloads using (message_id, sum, seq). */
export class Pbbp2ChunkAssembler {
  private readonly pending = new Map<string, {
    sum: number;
    chunks: (Uint8Array | undefined)[];
    received: number;
    expiresAt: number;
  }>();
  private readonly ttlMs: number;

  constructor(ttlMs = 15_000) {
    this.ttlMs = ttlMs;
  }

  push(messageId: string, sum: number, seq: number, payload: Uint8Array, now = Date.now()): Uint8Array | null {
    this.prune(now);
    if (sum <= 1 || !messageId) return payload;
    if (seq < 0 || seq >= sum) return null;
    let entry = this.pending.get(messageId);
    if (!entry || entry.sum !== sum) {
      entry = {
        sum,
        chunks: new Array<Uint8Array | undefined>(sum),
        received: 0,
        expiresAt: now + this.ttlMs,
      };
      this.pending.set(messageId, entry);
    }
    if (!entry.chunks[seq]) {
      entry.chunks[seq] = payload;
      entry.received += 1;
    }
    entry.expiresAt = now + this.ttlMs;
    if (entry.received < entry.sum) return null;
    this.pending.delete(messageId);
    return Buffer.concat(entry.chunks.map((c) => c ?? new Uint8Array(0)));
  }

  prune(now = Date.now()) {
    for (const [id, entry] of this.pending) {
      if (entry.expiresAt <= now) this.pending.delete(id);
    }
  }
}
