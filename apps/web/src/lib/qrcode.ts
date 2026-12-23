/**
 * Zero-dependency ISO/IEC 18004 QR Code matrix encoder (Versions 1–10, UTF-8 Byte Mode).
 *
 * Designed specifically for LAN pairing URLs (`http://<ip>:<port>/#m=1&p=<key>`):
 * uses ECC Level M (15% recovery) up to 106 UTF-8 bytes and automatically falls back
 * to ECC Level L (7% recovery) up to 271 UTF-8 bytes, evaluating all 8 mask patterns
 * so mobile cameras scan reliably on any display theme.
 */

interface VersionSpec {
  version: number;
  ecBits: number; // Format indicator: M = 0b00, L = 0b01
  eccPerBlock: number;
  blocks1: number;
  data1: number;
  blocks2: number;
  data2: number;
}

// ISO/IEC 18004 Table 9: ECC Level M (v1..v6) + ECC Level L fallback (v6..v10).
const SPECS: readonly VersionSpec[] = [
  {
    version: 1,
    ecBits: 0b00,
    eccPerBlock: 10,
    blocks1: 1,
    data1: 16,
    blocks2: 0,
    data2: 0,
  },
  {
    version: 2,
    ecBits: 0b00,
    eccPerBlock: 16,
    blocks1: 1,
    data1: 28,
    blocks2: 0,
    data2: 0,
  },
  {
    version: 3,
    ecBits: 0b00,
    eccPerBlock: 26,
    blocks1: 1,
    data1: 44,
    blocks2: 0,
    data2: 0,
  },
  {
    version: 4,
    ecBits: 0b00,
    eccPerBlock: 18,
    blocks1: 2,
    data1: 32,
    blocks2: 0,
    data2: 0,
  },
  {
    version: 5,
    ecBits: 0b00,
    eccPerBlock: 24,
    blocks1: 2,
    data1: 43,
    blocks2: 0,
    data2: 0,
  },
  {
    version: 6,
    ecBits: 0b00,
    eccPerBlock: 16,
    blocks1: 4,
    data1: 27,
    blocks2: 0,
    data2: 0,
  },
  {
    version: 6,
    ecBits: 0b01,
    eccPerBlock: 18,
    blocks1: 2,
    data1: 68,
    blocks2: 0,
    data2: 0,
  },
  {
    version: 7,
    ecBits: 0b01,
    eccPerBlock: 20,
    blocks1: 2,
    data1: 78,
    blocks2: 0,
    data2: 0,
  },
  {
    version: 8,
    ecBits: 0b01,
    eccPerBlock: 24,
    blocks1: 2,
    data1: 97,
    blocks2: 0,
    data2: 0,
  },
  {
    version: 9,
    ecBits: 0b01,
    eccPerBlock: 30,
    blocks1: 2,
    data1: 116,
    blocks2: 0,
    data2: 0,
  },
  {
    version: 10,
    ecBits: 0b01,
    eccPerBlock: 18,
    blocks1: 2,
    data1: 68,
    blocks2: 2,
    data2: 69,
  },
];

const ALIGNMENT_COORDS: Record<number, readonly number[]> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
};

function gfMul(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

function rsDivisor(degree: number): Uint8Array {
  const result = new Uint8Array(degree);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = gfMul(result[j], root);
      if (j + 1 < degree) result[j] ^= result[j + 1];
    }
    root = gfMul(root, 0x02);
  }
  return result;
}

function rsRemainder(data: Uint8Array, divisor: Uint8Array): Uint8Array {
  const result = new Uint8Array(divisor.length);
  for (const byte of data) {
    const factor = byte ^ result[0];
    result.copyWithin(0, 1);
    result[divisor.length - 1] = 0;
    for (let i = 0; i < divisor.length; i++) {
      result[i] ^= gfMul(divisor[i], factor);
    }
  }
  return result;
}

function selectSpec(byteLen: number): VersionSpec {
  for (const spec of SPECS) {
    const totalData = spec.blocks1 * spec.data1 + spec.blocks2 * spec.data2;
    const countBits = spec.version <= 9 ? 8 : 16;
    const maxBytes = Math.floor((totalData * 8 - 4 - countBits) / 8);
    if (byteLen <= maxBytes) return spec;
  }
  throw new RangeError(
    `QR payload exceeds supported length (${byteLen} bytes)`,
  );
}

function buildCodewords(payload: Uint8Array, spec: VersionSpec): Uint8Array {
  const totalData = spec.blocks1 * spec.data1 + spec.blocks2 * spec.data2;
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };

  // Byte mode indicator (0100) + character count
  pushBits(0b0100, 4);
  pushBits(payload.length, spec.version <= 9 ? 8 : 16);
  for (const b of payload) pushBits(b, 8);

  const capacityBits = totalData * 8;
  pushBits(0, Math.min(4, capacityBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const dataBytes = new Uint8Array(totalData);
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let b = 0; b < 8; b++) byte = (byte << 1) | bits[i + b];
    dataBytes[i >>> 3] = byte;
  }
  for (
    let i = bits.length >>> 3, padToggle = 0;
    i < totalData;
    i++, padToggle ^= 1
  ) {
    dataBytes[i] = padToggle === 0 ? 0xec : 0x11;
  }

  const divisor = rsDivisor(spec.eccPerBlock);
  const dataBlocks: Uint8Array[] = [];
  const eccBlocks: Uint8Array[] = [];
  let offset = 0;
  const totalBlocks = spec.blocks1 + spec.blocks2;
  for (let b = 0; b < totalBlocks; b++) {
    const len = b < spec.blocks1 ? spec.data1 : spec.data2;
    const slice = dataBytes.subarray(offset, offset + len);
    offset += len;
    dataBlocks.push(slice);
    eccBlocks.push(rsRemainder(slice, divisor));
  }

  const maxDataLen = Math.max(spec.data1, spec.data2);
  const out = new Uint8Array(totalData + totalBlocks * spec.eccPerBlock);
  let pos = 0;
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) out[pos++] = block[i];
    }
  }
  for (let i = 0; i < spec.eccPerBlock; i++) {
    for (const block of eccBlocks) out[pos++] = block[i];
  }
  return out;
}

function drawFormatBits(
  modules: boolean[][],
  isFunc: boolean[][],
  ecBits: number,
  mask: number,
) {
  const size = modules.length;
  const data = (ecBits << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;
  const bit = (i: number) => ((bits >>> i) & 1) !== 0;

  const set = (r: number, c: number, val: boolean) => {
    modules[r][c] = val;
    isFunc[r][c] = true;
  };

  for (let i = 0; i <= 5; i++) set(i, 8, bit(i));
  set(7, 8, bit(6));
  set(8, 8, bit(7));
  set(8, 7, bit(8));
  for (let i = 9; i < 15; i++) set(8, 14 - i, bit(i));

  for (let i = 0; i < 8; i++) set(8, size - 1 - i, bit(i));
  for (let i = 8; i < 15; i++) set(size - 15 + i, 8, bit(i));
  set(size - 8, 8, true);
}

function maskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function penaltyScore(modules: boolean[][]): number {
  const n = modules.length;
  let score = 0;

  // Adjacent same-color runs in rows & columns
  for (let i = 0; i < n; i++) {
    let rowRun = 1;
    let colRun = 1;
    for (let j = 1; j < n; j++) {
      if (modules[i][j] === modules[i][j - 1]) {
        rowRun++;
        if (rowRun === 5) score += 3;
        else if (rowRun > 5) score += 1;
      } else {
        rowRun = 1;
      }
      if (modules[j][i] === modules[j - 1][i]) {
        colRun++;
        if (colRun === 5) score += 3;
        else if (colRun > 5) score += 1;
      } else {
        colRun = 1;
      }
    }
  }

  // 2x2 same-color blocks
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const color = modules[r][c];
      if (
        color === modules[r][c + 1] &&
        color === modules[r + 1][c] &&
        color === modules[r + 1][c + 1]
      ) {
        score += 3;
      }
    }
  }

  // Dark/light balance
  let dark = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) if (modules[r][c]) dark++;
  }
  const total = n * n;
  const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
  if (k > 0) score += k * 10;
  return score;
}

/** Encodes a UTF-8 string into a square boolean QR module matrix (`true` = dark module). */
export function encodeQrMatrix(text: string): boolean[][] {
  const payload = new TextEncoder().encode(text);
  const spec = selectSpec(payload.length);
  const size = spec.version * 4 + 17;
  const modules = Array.from({ length: size }, () =>
    Array<boolean>(size).fill(false),
  );
  const isFunc = Array.from({ length: size }, () =>
    Array<boolean>(size).fill(false),
  );

  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    modules[r][c] = dark;
    isFunc[r][c] = true;
  };

  // Timing patterns
  for (let i = 0; i < size; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Finder patterns + white 1-module separators
  const drawFinder = (cx: number, cy: number) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        setFunc(cy + dy, cx + dx, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(size - 4, 3);
  drawFinder(3, size - 4);

  // Alignment patterns
  const align = ALIGNMENT_COORDS[spec.version] ?? [];
  for (let i = 0; i < align.length; i++) {
    for (let j = 0; j < align.length; j++) {
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === align.length - 1) ||
        (i === align.length - 1 && j === 0)
      ) {
        continue;
      }
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          setFunc(
            align[i] + dy,
            align[j] + dx,
            Math.max(Math.abs(dx), Math.abs(dy)) !== 1,
          );
        }
      }
    }
  }

  // Version info blocks (v7+)
  if (spec.version >= 7) {
    let rem = spec.version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (spec.version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(a, b, dark);
      setFunc(b, a, dark);
    }
  }

  // Reserve format info slots before zigzag placement
  drawFormatBits(modules, isFunc, spec.ecBits, 0);

  // Zigzag codeword placement
  const codewords = buildCodewords(payload, spec);
  let bitIdx = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        const upward = ((right + 1) & 2) === 0;
        const r = upward ? size - 1 - vert : vert;
        if (!isFunc[r][c] && bitIdx < codewords.length * 8) {
          modules[r][c] =
            ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) !== 0;
          bitIdx++;
        }
      }
    }
  }

  // Evaluate all 8 masks and keep the lowest-penalty matrix
  let bestMask = 0;
  let bestPenalty = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = modules.map((row, r) =>
      row.map((val, c) => (isFunc[r][c] ? val : val !== maskBit(mask, r, c))),
    );
    drawFormatBits(candidate, isFunc, spec.ecBits, mask);
    const score = penaltyScore(candidate);
    if (score < bestPenalty) {
      bestPenalty = score;
      bestMask = mask;
    }
  }

  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!isFunc[r][c] && maskBit(bestMask, r, c)) {
        modules[r][c] = !modules[r][c];
      }
    }
  }
  drawFormatBits(modules, isFunc, spec.ecBits, bestMask);
  return modules;
}

/** Builds a compact SVG `<path d="...">` string covering all dark modules with a 4-module quiet zone. */
export function buildQrSvgPath(
  matrix: boolean[][],
  quietZone = 3,
): {
  viewBoxSize: number;
  path: string;
} {
  const n = matrix.length;
  const parts: string[] = [];
  for (let r = 0; r < n; r++) {
    let c = 0;
    while (c < n) {
      if (!matrix[r][c]) {
        c++;
        continue;
      }
      let run = 1;
      while (c + run < n && matrix[r][c + run]) run++;
      parts.push(`M${c + quietZone} ${r + quietZone}h${run}v1h-${run}z`);
      c += run;
    }
  }
  return {
    viewBoxSize: n + quietZone * 2,
    path: parts.join(''),
  };
}
