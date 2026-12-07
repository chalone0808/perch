// Pure-TypeScript QR Code encoder (ISO/IEC 18004) — byte mode, ECC level L, versions 1–15.
// Produces a square boolean matrix (true = dark module) and a terminal half-block renderer.

type VersionSpec = {
  version: number
  dataCodewords: number
  ecPerBlock: number
  groups: [count: number, dataLen: number][]
  align: number[]
}

// ISO/IEC 18004 Table 9 (ECC Level L) and Annex E (alignment pattern centers), versions 1–15.
const VERSIONS: VersionSpec[] = [
  { version: 1,  dataCodewords: 19,  ecPerBlock: 7,  groups: [[1, 19]],            align: [] },
  { version: 2,  dataCodewords: 34,  ecPerBlock: 10, groups: [[1, 34]],            align: [6, 18] },
  { version: 3,  dataCodewords: 55,  ecPerBlock: 15, groups: [[1, 55]],            align: [6, 22] },
  { version: 4,  dataCodewords: 80,  ecPerBlock: 20, groups: [[1, 80]],            align: [6, 26] },
  { version: 5,  dataCodewords: 108, ecPerBlock: 26, groups: [[1, 108]],           align: [6, 30] },
  { version: 6,  dataCodewords: 136, ecPerBlock: 18, groups: [[2, 68]],            align: [6, 34] },
  { version: 7,  dataCodewords: 156, ecPerBlock: 20, groups: [[2, 78]],            align: [6, 22, 38] },
  { version: 8,  dataCodewords: 194, ecPerBlock: 24, groups: [[2, 97]],            align: [6, 24, 42] },
  { version: 9,  dataCodewords: 232, ecPerBlock: 30, groups: [[2, 116]],           align: [6, 26, 46] },
  { version: 10, dataCodewords: 274, ecPerBlock: 18, groups: [[2, 68], [2, 69]],   align: [6, 28, 50] },
  { version: 11, dataCodewords: 324, ecPerBlock: 20, groups: [[4, 81]],            align: [6, 30, 54] },
  { version: 12, dataCodewords: 370, ecPerBlock: 24, groups: [[2, 92], [2, 93]],   align: [6, 32, 58] },
  { version: 13, dataCodewords: 428, ecPerBlock: 26, groups: [[4, 107]],           align: [6, 34, 62] },
  { version: 14, dataCodewords: 461, ecPerBlock: 30, groups: [[3, 115], [1, 116]], align: [6, 26, 46, 66] },
  { version: 15, dataCodewords: 523, ecPerBlock: 22, groups: [[5, 87], [1, 88]],   align: [6, 26, 48, 70] },
]

// GF(256) arithmetic with primitive polynomial 0x11d.
const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]!
}

function gfMul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!
}

function rsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1])
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1)
    const root = GF_EXP[i]!
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]!
      next[j + 1] ^= gfMul(poly[j]!, root)
    }
    poly = next
  }
  return poly
}

function rsRemainder(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = rsGenerator(ecLen)
  const rem = new Uint8Array(ecLen)
  for (let i = 0; i < data.length; i++) {
    const factor = data[i]! ^ rem[0]!
    rem.copyWithin(0, 1)
    rem[ecLen - 1] = 0
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) rem[j] ^= gfMul(gen[j + 1]!, factor)
    }
  }
  return rem
}

function selectVersion(byteLen: number): VersionSpec {
  for (const spec of VERSIONS) {
    const countBits = spec.version <= 9 ? 8 : 16
    const overheadBytes = Math.ceil((4 + countBits) / 8)
    // Exact bit budget: 4 (mode) + countBits + 8 * byteLen <= 8 * dataCodewords
    if (4 + countBits + byteLen * 8 <= spec.dataCodewords * 8 && overheadBytes > 0) {
      return spec
    }
  }
  throw new Error(`QR payload too large (${byteLen} bytes; max 520 for version 15-L)`)
}

function encodeDataCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const bits: number[] = []
  const push = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1)
  }
  push(0b0100, 4) // Byte mode
  push(bytes.length, spec.version <= 9 ? 8 : 16)
  for (const b of bytes) push(b, 8)

  const capBits = spec.dataCodewords * 8
  const termLen = Math.min(4, capBits - bits.length)
  for (let i = 0; i < termLen; i++) bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)

  const out = new Uint8Array(spec.dataCodewords)
  let pos = 0
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j]!
    out[pos++] = byte
  }
  const pad = [0xec, 0x11]
  let pi = 0
  while (pos < spec.dataCodewords) out[pos++] = pad[pi++ & 1]!
  return out
}

function interleaveBlocks(data: Uint8Array, spec: VersionSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = []
  const ecBlocks: Uint8Array[] = []
  let offset = 0
  for (const [count, len] of spec.groups) {
    for (let i = 0; i < count; i++) {
      const block = data.subarray(offset, offset + len)
      offset += len
      dataBlocks.push(block)
      ecBlocks.push(rsRemainder(block, spec.ecPerBlock))
    }
  }
  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length))
  const totalLen = data.length + ecBlocks.length * spec.ecPerBlock
  const result = new Uint8Array(totalLen)
  let pos = 0
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) result[pos++] = block[i]!
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const ec of ecBlocks) result[pos++] = ec[i]!
  }
  return result
}

function formatBits(mask: number): number {
  // ECC Level L = 01
  const data = (0b01 << 3) | (mask & 7)
  let rem = data << 10
  for (let i = 14; i >= 10; i--) {
    if ((rem >> i) & 1) rem ^= 0x537 << (i - 10)
  }
  return ((data << 10) | rem) ^ 0x5412
}

function versionBits(version: number): number {
  let rem = version << 12
  for (let i = 17; i >= 12; i--) {
    if ((rem >> i) & 1) rem ^= 0x1f25 << (i - 12)
  }
  return (version << 12) | rem
}

const MASKS: ((r: number, c: number) => boolean)[] = [
  (r, c) => (r + c) % 2 === 0,
  (r, _c) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
]

function buildTemplate(spec: VersionSpec): { modules: boolean[][]; isFunction: boolean[][] } {
  const size = 17 + 4 * spec.version
  const modules: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false))
  const isFunction: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false))

  const setFn = (r: number, c: number, dark: boolean) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      modules[r]![c] = dark
      isFunction[r]![c] = true
    }
  }

  // Finder patterns + 1-module separators
  const drawFinder = (r0: number, c0: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr, c = c0 + dc
        if (r < 0 || r >= size || c < 0 || c >= size) continue
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
        const dark = inOuter && (
          dr === 0 || dr === 6 || dc === 0 || dc === 6 ||
          (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
        )
        setFn(r, c, dark)
      }
    }
  }
  drawFinder(0, 0)
  drawFinder(0, size - 7)
  drawFinder(size - 7, 0)

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFn(6, i, i % 2 === 0)
    setFn(i, 6, i % 2 === 0)
  }

  // Alignment patterns
  const centers = spec.align
  for (const r of centers) {
    for (const c of centers) {
      // Skip corners overlapping finder patterns
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const d = Math.max(Math.abs(dr), Math.abs(dc))
          setFn(r + dr, c + dc, d !== 1)
        }
      }
    }
  }

  // Reserve format info areas + dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFn(8, i, false)
      setFn(i, 8, false)
    }
  }
  for (let i = size - 8; i < size; i++) {
    setFn(8, i, false)
    setFn(i, 8, false)
  }
  setFn(size - 8, 8, true) // Dark module

  // Version info (versions >= 7)
  if (spec.version >= 7) {
    const bits = versionBits(spec.version)
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >> i) & 1) === 1
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      setFn(a, b, dark)
      setFn(b, a, dark)
    }
  }

  return { modules, isFunction }
}

function drawFormat(modules: boolean[][], mask: number) {
  const size = modules.length
  const bits = formatBits(mask)
  const bit = (idx: number) => ((bits >> idx) & 1) === 1

  // Top-left copy (row 8 left-to-right, then col 8 bottom-to-top)
  const tlRows = [8, 8, 8, 8, 8, 8, 8, 8, 7, 5, 4, 3, 2, 1, 0]
  const tlCols = [0, 1, 2, 3, 4, 5, 7, 8, 8, 8, 8, 8, 8, 8, 8]
  for (let i = 0; i < 15; i++) {
    modules[tlRows[i]!]![tlCols[i]!] = bit(14 - i)
  }

  // Bottom-left + top-right copy
  for (let i = 0; i < 7; i++) {
    modules[size - 1 - i]![8] = bit(14 - i)
  }
  for (let i = 0; i < 8; i++) {
    modules[8]![size - 8 + i] = bit(7 - i)
  }
}

function placeData(modules: boolean[][], isFunction: boolean[][], codewords: Uint8Array) {
  const size = modules.length
  let bitIndex = 0
  const totalBits = codewords.length * 8
  let upward = true
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5 // Skip vertical timing column
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx
        if (isFunction[r]![c]) continue
        let dark = false
        if (bitIndex < totalBits) {
          dark = ((codewords[bitIndex >> 3]! >> (7 - (bitIndex & 7))) & 1) === 1
        }
        modules[r]![c] = dark
        bitIndex++
      }
    }
    upward = !upward
  }
}

function penaltyScore(modules: boolean[][]): number {
  const size = modules.length
  let score = 0

  // Rule 1: adjacent modules in row/col with same color
  for (let r = 0; r < size; r++) {
    let runColor = modules[r]![0]!
    let runLen = 1
    for (let c = 1; c < size; c++) {
      if (modules[r]![c] === runColor) {
        runLen++
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5)
        runColor = modules[r]![c]!
        runLen = 1
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5)
  }
  for (let c = 0; c < size; c++) {
    let runColor = modules[0]![c]!
    let runLen = 1
    for (let r = 1; r < size; r++) {
      if (modules[r]![c] === runColor) {
        runLen++
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5)
        runColor = modules[r]![c]!
        runLen = 1
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5)
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const color = modules[r]![c]!
      if (modules[r]![c + 1] === color && modules[r + 1]![c] === color && modules[r + 1]![c + 1] === color) {
        score += 3
      }
    }
  }

  // Rule 3: finder-like 1:1:3:1:1 ratio with 4 light modules on either side
  const matchesPattern = (arr: boolean[], i: number) => {
    const a = arr[i]! && !arr[i + 1]! && arr[i + 2]! && arr[i + 3]! && arr[i + 4]! && !arr[i + 5]! && arr[i + 6]! &&
      !arr[i + 7]! && !arr[i + 8]! && !arr[i + 9]! && !arr[i + 10]!
    const b = !arr[i]! && !arr[i + 1]! && !arr[i + 2]! && !arr[i + 3]! && arr[i + 4]! && !arr[i + 5]! &&
      arr[i + 6]! && arr[i + 7]! && arr[i + 8]! && !arr[i + 9]! && arr[i + 10]!
    return a || b
  }
  for (let r = 0; r < size; r++) {
    const row = modules[r]!
    for (let c = 0; c <= size - 11; c++) {
      if (matchesPattern(row, c)) score += 40
    }
  }
  const col = new Array<boolean>(size)
  for (let c = 0; c < size; c++) {
    for (let r = 0; r < size; r++) col[r] = modules[r]![c]!
    for (let r = 0; r <= size - 11; r++) {
      if (matchesPattern(col, r)) score += 40
    }
  }

  // Rule 4: balance of dark/light modules
  let dark = 0
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) if (modules[r]![c]) dark++
  }
  const total = size * size
  const k = Math.floor(Math.abs(dark * 20 - total * 10) / total)
  score += k * 10

  return score
}

/** Encode a UTF-8 string into a QR Code matrix (ECC level L, versions 1–15). */
export function encodeQR(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text)
  const spec = selectVersion(bytes.length)
  const data = encodeDataCodewords(bytes, spec)
  const codewords = interleaveBlocks(data, spec)
  const { modules: base, isFunction } = buildTemplate(spec)
  placeData(base, isFunction, codewords)

  const size = base.length
  let bestScore = Infinity
  let bestMatrix: boolean[][] = base

  for (let mask = 0; mask < 8; mask++) {
    const fn = MASKS[mask]!
    const cand: boolean[][] = base.map((row, r) =>
      row.map((val, c) => (isFunction[r]![c] ? val : fn(r, c) ? !val : val)),
    )
    drawFormat(cand, mask)
    const score = penaltyScore(cand)
    if (score < bestScore) {
      bestScore = score
      bestMatrix = cand
    }
  }

  return bestMatrix
}

/** Render a QR matrix to ANSI half-block art with a 2-module quiet zone and explicit black-on-white colors. */
export function renderQRTerminal(matrix: boolean[][]): string {
  const size = matrix.length
  const quiet = 2
  const total = size + quiet * 2
  const at = (r: number, c: number): boolean => {
    const mr = r - quiet
    const mc = c - quiet
    if (mr < 0 || mr >= size || mc < 0 || mc >= size) return false
    return !!matrix[mr]![mc]
  }
  const lines: string[] = []
  for (let r = 0; r < total; r += 2) {
    let line = '\x1b[30;47m'
    for (let c = 0; c < total; c++) {
      const top = at(r, c)
      const bot = r + 1 < total ? at(r + 1, c) : false
      line += top && bot ? '█' : top ? '▀' : bot ? '▄' : ' '
    }
    line += '\x1b[0m'
    lines.push(line)
  }
  return lines.join('\n')
}
