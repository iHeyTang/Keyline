/**
 * Pure TypeScript, zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, ECC Level M, Versions 1..20).
 * Renders a crisp offline SVG so sensitive OAuth / device-registration URLs never leave the user's device.
 */

// ECC Level M parameters per QR version (1..20): [totalCodewords, ecCodewordsPerBlock, numBlocks]
// Derived directly from ISO/IEC 18004 Table 9 (Level M).
const VERSION_M_PARAMS: ReadonlyArray<readonly [total: number, ecPerBlock: number, blocks: number]> = [
  [0, 0, 0], // placeholder for 1-based indexing
  [26, 10, 1],    // V1  (21x21)  -> 16 data bytes
  [44, 16, 1],    // V2  (25x25)  -> 28
  [70, 26, 1],    // V3  (29x29)  -> 44
  [100, 18, 2],   // V4  (33x33)  -> 64
  [134, 24, 2],   // V5  (37x37)  -> 86
  [172, 16, 4],   // V6  (41x41)  -> 108
  [196, 18, 4],   // V7  (45x45)  -> 124
  [242, 22, 4],   // V8  (49x49)  -> 154
  [292, 22, 5],   // V9  (53x53)  -> 182
  [346, 26, 5],   // V10 (57x57)  -> 216
  [404, 30, 5],   // V11 (61x61)  -> 254
  [466, 22, 8],   // V12 (65x65)  -> 290
  [532, 22, 9],   // V13 (69x69)  -> 334
  [581, 24, 9],   // V14 (73x73)  -> 365
  [655, 24, 10],  // V15 (77x77)  -> 415
  [733, 28, 10],  // V16 (81x81)  -> 453
  [815, 28, 11],  // V17 (85x85)  -> 507
  [901, 26, 13],  // V18 (89x89)  -> 563
  [991, 26, 14],  // V19 (93x93)  -> 627
  [1085, 26, 16], // V20 (97x97)  -> 669
];

const ALIGNMENT_POSITIONS: ReadonlyArray<readonly number[]> = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
  [6, 26, 48, 70],
  [6, 26, 50, 74],
  [6, 30, 54, 78],
  [6, 30, 56, 82],
  [6, 30, 58, 86],
  [6, 34, 62, 90],
];

// GF(256) arithmetic with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11D)
function gfMul(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i -= 1) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

function reedSolomonDivisor(degree: number): Uint8Array {
  const result = new Uint8Array(degree);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < degree; j += 1) {
      result[j] = gfMul(result[j]!, root);
      if (j + 1 < degree) result[j]! ^= result[j + 1]!;
    }
    root = gfMul(root, 0x02);
  }
  return result;
}

function reedSolomonRemainder(data: Uint8Array, divisor: Uint8Array): Uint8Array {
  const result = new Uint8Array(divisor.length);
  for (const byte of data) {
    const factor = byte ^ result[0]!;
    result.copyWithin(0, 1);
    result[result.length - 1] = 0;
    for (let i = 0; i < divisor.length; i += 1) {
      result[i]! ^= gfMul(divisor[i]!, factor);
    }
  }
  return result;
}

function appendBits(out: number[], value: number, bitCount: number) {
  for (let i = bitCount - 1; i >= 0; i -= 1) {
    out.push((value >>> i) & 1);
  }
}

function selectVersion(byteLen: number): number {
  for (let ver = 1; ver < VERSION_M_PARAMS.length; ver += 1) {
    const [total, ecPerBlock, blocks] = VERSION_M_PARAMS[ver]!;
    const dataCapacityBits = (total - ecPerBlock * blocks) * 8;
    const countBits = ver <= 9 ? 8 : 16;
    const neededBits = 4 + countBits + byteLen * 8;
    if (neededBits <= dataCapacityBits) return ver;
  }
  throw new Error("二维码内容过长，超出编码容量上限。");
}

function encodeDataCodewords(bytes: Uint8Array, version: number): Uint8Array {
  const [total, ecPerBlock, blocks] = VERSION_M_PARAMS[version]!;
  const dataCodewords = total - ecPerBlock * blocks;
  const capacityBits = dataCodewords * 8;
  const countBits = version <= 9 ? 8 : 16;

  const bits: number[] = [];
  // Mode indicator: Byte (0100)
  appendBits(bits, 0b0100, 4);
  appendBits(bits, bytes.length, countBits);
  for (const byte of bytes) {
    appendBits(bits, byte, 8);
  }
  // Terminator (up to 4 zero bits)
  appendBits(bits, 0, Math.min(4, capacityBits - bits.length));
  // Pad to byte boundary
  appendBits(bits, 0, (8 - (bits.length % 8)) % 8);
  // Pad bytes alternating 0xEC, 0x11
  for (let padByte = 0xec; bits.length < capacityBits; padByte ^= 0xec ^ 0x11) {
    appendBits(bits, padByte, 8);
  }

  const out = new Uint8Array(dataCodewords);
  for (let i = 0; i < bits.length; i += 1) {
    out[i >>> 3]! |= bits[i]! << (7 - (i & 7));
  }
  return out;
}

function interleaveCodewords(data: Uint8Array, version: number): Uint8Array {
  const [total, ecPerBlock, numBlocks] = VERSION_M_PARAMS[version]!;
  const numShortBlocks = numBlocks - (total % numBlocks);
  const shortBlockLen = Math.floor(total / numBlocks);
  const divisor = reedSolomonDivisor(ecPerBlock);

  const dataBlocks: Uint8Array[] = [];
  const eccBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let b = 0; b < numBlocks; b += 1) {
    const dataLen = shortBlockLen - ecPerBlock + (b < numShortBlocks ? 0 : 1);
    const block = data.subarray(offset, offset + dataLen);
    offset += dataLen;
    dataBlocks.push(block);
    eccBlocks.push(reedSolomonRemainder(block, divisor));
  }

  const result = new Uint8Array(total);
  let pos = 0;
  const maxDataLen = shortBlockLen - ecPerBlock + (numShortBlocks < numBlocks ? 1 : 0);
  for (let i = 0; i < maxDataLen; i += 1) {
    for (let b = 0; b < numBlocks; b += 1) {
      const blk = dataBlocks[b]!;
      if (i < blk.length) result[pos++] = blk[i]!;
    }
  }
  for (let i = 0; i < ecPerBlock; i += 1) {
    for (let b = 0; b < numBlocks; b += 1) {
      result[pos++] = eccBlocks[b]![i]!;
    }
  }
  return result;
}

function drawFunctionPatterns(size: number, version: number): { modules: Uint8Array; isFunc: Uint8Array } {
  const modules = new Uint8Array(size * size);
  const isFunc = new Uint8Array(size * size);

  const setFunc = (x: number, y: number, dark: boolean) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const idx = y * size + x;
    modules[idx] = dark ? 1 : 0;
    isFunc[idx] = 1;
  };

  // Timing patterns
  for (let i = 0; i < size; i += 1) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Three 7x7 finder patterns + 1-module white separator
  const drawFinder = (cx: number, cy: number) => {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        setFunc(cx + dx, cy + dy, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(size - 4, 3);
  drawFinder(3, size - 4);

  // Alignment patterns (V2+)
  const coords = ALIGNMENT_POSITIONS[version] ?? [];
  for (let i = 0; i < coords.length; i += 1) {
    for (let j = 0; j < coords.length; j += 1) {
      const last = coords.length - 1;
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
      const cx = coords[i]!;
      const cy = coords[j]!;
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          setFunc(cx + dx, cy + dy, dist !== 1);
        }
      }
    }
  }

  // Reserve format information strips (filled after mask selection)
  for (let i = 0; i <= 5; i += 1) {
    setFunc(8, i, false);
    setFunc(i, 8, false);
  }
  setFunc(8, 7, false);
  setFunc(8, 8, false);
  setFunc(7, 8, false);
  for (let i = 0; i < 8; i += 1) {
    setFunc(size - 1 - i, 8, false);
  }
  for (let i = 0; i < 7; i += 1) {
    setFunc(8, size - 1 - i, false);
  }
  // Dark module
  setFunc(8, size - 8, true);

  // Version information (V7+)
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i += 1) {
      rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    }
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i += 1) {
      const dark = ((bits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(a, b, dark);
      setFunc(b, a, dark);
    }
  }

  return { modules, isFunc };
}

function drawFormatBits(modules: Uint8Array, size: number, mask: number) {
  // ECC Level M format indicator bits = 00
  const data = (0b00 << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i += 1) {
    rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  }
  const bits = ((data << 10) | rem) ^ 0x5412;

  const set = (x: number, y: number, bitIndex: number) => {
    modules[y * size + x] = (bits >>> bitIndex) & 1;
  };
  for (let i = 0; i <= 5; i += 1) set(8, i, i);
  set(8, 7, 6);
  set(8, 8, 7);
  set(7, 8, 8);
  for (let i = 9; i < 15; i += 1) set(14 - i, 8, i);

  for (let i = 0; i < 8; i += 1) set(size - 1 - i, 8, i);
  for (let i = 8; i < 15; i += 1) set(8, size - 15 + i, i);
  modules[(size - 8) * size + 8] = 1;
}

function placeCodewords(modules: Uint8Array, isFunc: Uint8Array, size: number, codewords: Uint8Array) {
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        const idx = y * size + x;
        if (!isFunc[idx] && bitIdx < totalBits) {
          modules[idx] = (codewords[bitIdx >>> 3]! >>> (7 - (bitIdx & 7))) & 1;
          bitIdx += 1;
        }
      }
    }
  }
}

function maskBit(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    case 7: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
    default: return false;
  }
}

function applyMask(modules: Uint8Array, isFunc: Uint8Array, size: number, mask: number) {
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const idx = y * size + x;
      if (!isFunc[idx] && maskBit(mask, x, y)) {
        modules[idx]! ^= 1;
      }
    }
  }
}

function scorePenalty(modules: Uint8Array, size: number): number {
  let penalty = 0;
  // Rule 1: adjacent same-color runs in rows & columns
  for (let y = 0; y < size; y += 1) {
    let runColor = modules[y * size]!;
    let runLen = 1;
    for (let x = 1; x < size; x += 1) {
      const c = modules[y * size + x]!;
      if (c === runColor) {
        runLen += 1;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        runColor = c;
        runLen = 1;
      }
    }
  }
  for (let x = 0; x < size; x += 1) {
    let runColor = modules[x]!;
    let runLen = 1;
    for (let y = 1; y < size; y += 1) {
      const c = modules[y * size + x]!;
      if (c === runColor) {
        runLen += 1;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        runColor = c;
        runLen = 1;
      }
    }
  }
  // Rule 2: 2x2 same-color blocks
  for (let y = 0; y < size - 1; y += 1) {
    for (let x = 0; x < size - 1; x += 1) {
      const c = modules[y * size + x]!;
      if (
        c === modules[y * size + x + 1]
        && c === modules[(y + 1) * size + x]
        && c === modules[(y + 1) * size + x + 1]
      ) {
        penalty += 3;
      }
    }
  }
  // Rule 4: dark module ratio balance
  let dark = 0;
  for (let i = 0; i < modules.length; i += 1) dark += modules[i]!;
  const k = Math.floor(Math.abs(dark * 20 - modules.length * 10) / modules.length);
  penalty += k * 10;
  return penalty;
}

export interface QrMatrix {
  version: number;
  size: number;
  modules: Uint8Array;
}

export function encodeQrMatrix(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const version = selectVersion(bytes.length);
  const size = version * 4 + 17;
  const data = encodeDataCodewords(bytes, version);
  const codewords = interleaveCodewords(data, version);
  const { modules, isFunc } = drawFunctionPatterns(size, version);
  placeCodewords(modules, isFunc, size, codewords);

  let bestMask = 0;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < 8; mask += 1) {
    applyMask(modules, isFunc, size, mask);
    drawFormatBits(modules, size, mask);
    const score = scorePenalty(modules, size);
    if (score < bestScore) {
      bestScore = score;
      bestMask = mask;
    }
    applyMask(modules, isFunc, size, mask);
  }
  applyMask(modules, isFunc, size, bestMask);
  drawFormatBits(modules, size, bestMask);

  return { version, size, modules };
}

/**
 * Generates an inline SVG string with a 4-module quiet zone (ISO/IEC 18004 standard).
 */
export function encodeQrSvg(text: string, quietZone = 4): string {
  const { size, modules } = encodeQrMatrix(text);
  const total = size + quietZone * 2;
  const parts: string[] = [];
  for (let y = 0; y < size; y += 1) {
    let x = 0;
    while (x < size) {
      if (!modules[y * size + x]) {
        x += 1;
        continue;
      }
      const start = x;
      while (x < size && modules[y * size + x]) x += 1;
      const run = x - start;
      parts.push(`M${start + quietZone} ${y + quietZone}h${run}v1h-${run}z`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#ffffff"/><path fill="#111111" d="${parts.join("")}"/></svg>`;
}

export function encodeQrDataUrl(text: string, quietZone = 4): string {
  return `data:image/svg+xml;utf8,${encodeURIComponent(encodeQrSvg(text, quietZone))}`;
}
