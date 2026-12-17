// Zero-dependency ISO/IEC 18004 QR Code generator (Byte mode, ECC Level L, Versions 1–6).
// Produces a crisp, standards-compliant SVG for pairing URLs up to 134 UTF-8 bytes.

// Version tables for ECC Level L (1-indexed: v = 1..6):
// [dataCodewords, ecCodewordsPerBlock, numBlocks, alignmentCenters]
const VERSIONS = [
  null,
  [19, 7, 1, []],
  [34, 10, 1, [6, 18]],
  [55, 15, 1, [6, 22]],
  [80, 20, 1, [6, 26]],
  [108, 26, 1, [6, 30]],
  [136, 18, 2, [6, 34]],
];

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}
const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

function rsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], EXP[i]);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data, ecLen) {
  const gen = rsGenerator(ecLen);
  const rem = new Uint8Array(ecLen);
  for (const b of data) {
    const factor = b ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    for (let i = 0; i < ecLen; i++) rem[i] ^= gfMul(gen[i + 1], factor);
  }
  return rem;
}

function formatBits(mask) {
  // ECC Level L = 01
  const data = (0b01 << 3) | mask;
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

const MASK_FNS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function encodeCodewords(bytes) {
  // 4-bit mode (0100) + 8-bit length + bytes + up to 4-bit terminator
  let version = 0;
  for (let v = 1; v < VERSIONS.length; v++) {
    if (bytes.length <= VERSIONS[v][0] - 2) {
      version = v;
      break;
    }
  }
  if (!version) throw new Error('QR payload too long');
  const [dataCap, ecLen, numBlocks] = VERSIONS[version];

  const bits = [];
  const push = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };
  push(0b0100, 4); // Byte mode
  push(bytes.length, 8);
  for (const b of bytes) push(b, 8);
  for (let i = 0; i < 4 && bits.length < dataCap * 8; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    data.push(b);
  }
  const pad = [0xec, 0x11];
  for (let i = 0; data.length < dataCap; i++) data.push(pad[i % 2]);

  // Split into blocks, compute RS ECC, and interleave
  const blockSize = dataCap / numBlocks;
  const blocks = [];
  const ecs = [];
  for (let i = 0; i < numBlocks; i++) {
    const blk = data.slice(i * blockSize, (i + 1) * blockSize);
    blocks.push(blk);
    ecs.push(rsRemainder(blk, ecLen));
  }
  const out = [];
  for (let i = 0; i < blockSize; i++) for (const blk of blocks) out.push(blk[i]);
  for (let i = 0; i < ecLen; i++) for (const ec of ecs) out.push(ec[i]);
  return { version, codewords: out };
}

export function qrMatrix(text) {
  const bytes = Buffer.from(String(text), 'utf8');
  const { version, codewords } = encodeCodewords(bytes);
  const size = 17 + 4 * version;
  const mod = Array.from({ length: size }, () => new Uint8Array(size));
  const isFn = Array.from({ length: size }, () => new Uint8Array(size));

  const setFn = (r, c, dark) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    mod[r][c] = dark ? 1 : 0;
    isFn[r][c] = 1;
  };

  // Finder patterns + separators
  for (const [fr, fc] of [[0, 0], [0, size - 7], [size - 7, 0]]) {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark = inOuter && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFn(fr + dr, fc + dc, dark);
      }
    }
  }
  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }
  // Alignment patterns (Versions 2–6)
  const align = VERSIONS[version][3];
  for (const ar of align) {
    for (const ac of align) {
      if (isFn[ar][ac]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setFn(ar + dr, ac + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }
  // Dark module + reserve format areas
  setFn(4 * version + 9, 8, true);
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      isFn[8][i] = 1;
      isFn[i][8] = 1;
    }
  }
  for (let i = 0; i < 8; i++) {
    isFn[8][size - 1 - i] = 1;
    if (i < 7) isFn[size - 1 - i][8] = 1;
  }

  // Place data bits in upward/downward 2-column zigzag
  const bitStream = [];
  for (const cw of codewords) for (let i = 7; i >= 0; i--) bitStream.push((cw >> i) & 1);
  let bi = 0;
  let up = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = up ? size - 1 - step : step;
      for (const c of [right, right - 1]) {
        if (!isFn[r][c]) mod[r][c] = bi < bitStream.length ? bitStream[bi++] : 0;
      }
    }
    up = !up;
  }

  // Pick mask with lowest penalty score
  const writeFormat = (grid, mask) => {
    const fb = formatBits(mask);
    for (let i = 0; i <= 5; i++) grid[8][i] = (fb >> (14 - i)) & 1;
    grid[8][7] = (fb >> 8) & 1;
    grid[8][8] = (fb >> 7) & 1;
    grid[7][8] = (fb >> 6) & 1;
    for (let i = 9; i < 15; i++) grid[14 - i][8] = (fb >> (14 - i)) & 1;
    for (let i = 0; i < 8; i++) grid[8][size - 1 - i] = (fb >> i) & 1;
    for (let i = 0; i < 7; i++) grid[size - 1 - i][8] = (fb >> (14 - i)) & 1;
  };

  let bestGrid = null;
  let bestScore = Infinity;
  for (let m = 0; m < 8; m++) {
    const g = mod.map((row) => new Uint8Array(row));
    const fn = MASK_FNS[m];
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (!isFn[r][c] && fn(r, c)) g[r][c] ^= 1;
    writeFormat(g, m);
    let score = 0;
    // Penalty: runs of 5+ and 2x2 blocks
    for (let r = 0; r < size; r++) {
      let run = 1;
      for (let c = 1; c < size; c++) {
        if (g[r][c] === g[r][c - 1]) run++;
        else { if (run >= 5) score += run - 2; run = 1; }
      }
      if (run >= 5) score += run - 2;
    }
    for (let c = 0; c < size; c++) {
      let run = 1;
      for (let r = 1; r < size; r++) {
        if (g[r][c] === g[r - 1][c]) run++;
        else { if (run >= 5) score += run - 2; run = 1; }
      }
      if (run >= 5) score += run - 2;
    }
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = g[r][c];
        if (v === g[r][c + 1] && v === g[r + 1][c] && v === g[r + 1][c + 1]) score += 3;
      }
    }
    if (score < bestScore) {
      bestScore = score;
      bestGrid = g;
    }
  }
  return bestGrid;
}

export function qrSvg(text, { margin = 4 } = {}) {
  const g = qrMatrix(text);
  const size = g.length;
  const total = size + margin * 2;
  let d = '';
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (g[r][c]) d += `M${c + margin},${r + margin}h1v1h-1z`;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" role="img" aria-label="QR code to open Hive on your phone" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#ffffff"/><path d="${d}" fill="#111111"/></svg>`;
}
