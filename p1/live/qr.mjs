// A QR code for the pairing address, drawn as SVG on this Mac (no library, nothing sent anywhere). Byte mode,
// error correction level M, versions 1 to 10 (up to 213 bytes), the mask with the lowest penalty. The steps follow
// ISO/IEC 18004 in the same order as Project Nayuki's reference encoder.

// Level M: total codewords, error-correction codewords per block, and the data length of each block.
const versions = [null,
  { total: 26, ec: 10, blocks: [16] }, { total: 44, ec: 16, blocks: [28] }, { total: 70, ec: 26, blocks: [44] },
  { total: 100, ec: 18, blocks: [32, 32] }, { total: 134, ec: 24, blocks: [43, 43] }, { total: 172, ec: 16, blocks: [27, 27, 27, 27] },
  { total: 196, ec: 18, blocks: [31, 31, 31, 31] }, { total: 242, ec: 22, blocks: [38, 38, 39, 39] },
  { total: 292, ec: 22, blocks: [36, 36, 36, 37, 37] }, { total: 346, ec: 26, blocks: [43, 43, 43, 43, 44] }]
const alignments = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]]

function gfMultiply(x, y) {
  let z = 0
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d)
    z ^= ((y >>> i) & 1) * x
  }
  return z
}
function divisor(degree) {
  const result = new Array(degree).fill(0)
  result[degree - 1] = 1
  let root = 1
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < result.length; j++) {
      result[j] = gfMultiply(result[j], root)
      if (j + 1 < result.length) result[j] ^= result[j + 1]
    }
    root = gfMultiply(root, 0x02)
  }
  return result
}
function remainder(data, by) {
  const result = by.map(() => 0)
  for (const byte of data) {
    const factor = byte ^ result.shift()
    result.push(0)
    by.forEach((coefficient, i) => { result[i] ^= gfMultiply(coefficient, factor) })
  }
  return result
}

// The data and error-correction codewords, interleaved block by block.
function codewords(bytes, version) {
  const spec = versions[version]
  const capacity = spec.blocks.reduce((sum, n) => sum + n, 0)
  const bits = []
  const put = (value, length) => { for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1) }
  put(0b0100, 4)
  put(bytes.length, version < 10 ? 8 : 16)
  for (const byte of bytes) put(byte, 8)
  put(0, Math.min(4, capacity * 8 - bits.length))
  put(0, (8 - bits.length % 8) % 8)
  for (let pad = 0xec; bits.length < capacity * 8; pad ^= 0xec ^ 0x11) put(pad, 8)
  const data = []
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((byte, bit) => byte << 1 | bit, 0))
  const by = divisor(spec.ec)
  const blocks = []
  let at = 0
  for (const length of spec.blocks) { const part = data.slice(at, at + length); at += length; blocks.push({ data: part, ec: remainder(part, by) }) }
  const out = []
  for (let i = 0; i < Math.max(...spec.blocks); i++) for (const block of blocks) if (i < block.data.length) out.push(block.data[i])
  for (let i = 0; i < spec.ec; i++) for (const block of blocks) out.push(block.ec[i])
  return out
}

function matrix(version) {
  const size = version * 4 + 17
  const modules = Array.from({ length: size }, () => new Array(size).fill(false))
  const fixed = Array.from({ length: size }, () => new Array(size).fill(false))
  const set = (x, y, dark) => { modules[y][x] = dark; fixed[y][x] = true }
  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0) }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const x = cx + dx, y = cy + dy
      if (x < 0 || y < 0 || x >= size || y >= size) continue
      const distance = Math.max(Math.abs(dx), Math.abs(dy))
      set(x, y, distance !== 2 && distance !== 4)
    }
  }
  const spots = alignments[version]
  for (let i = 0; i < spots.length; i++) for (let j = 0; j < spots.length; j++) {
    if ((i === 0 && j === 0) || (i === 0 && j === spots.length - 1) || (i === spots.length - 1 && j === 0)) continue
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(spots[i] + dx, spots[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
  }
  if (version >= 7) {
    let rest = version
    for (let i = 0; i < 12; i++) rest = (rest << 1) ^ ((rest >>> 11) * 0x1f25)
    const bits = version << 12 | rest
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1
      const a = size - 11 + i % 3, b = Math.floor(i / 3)
      set(a, b, dark); set(b, a, dark)
    }
  }
  return { size, modules, fixed }
}

function drawFormat(state, mask) {
  const { size, modules, fixed } = state
  const value = 0b00 << 3 | mask
  let rest = value
  for (let i = 0; i < 10; i++) rest = (rest << 1) ^ ((rest >>> 9) * 0x537)
  const bits = (value << 10 | rest) ^ 0x5412
  const bit = i => ((bits >>> i) & 1) === 1
  const set = (x, y, dark) => { modules[y][x] = dark; fixed[y][x] = true }
  for (let i = 0; i <= 5; i++) set(8, i, bit(i))
  set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8))
  for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i))
  for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i))
  for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i))
  set(8, size - 8, true)
}

function place(state, words) {
  const { size, modules, fixed } = state
  let i = 0
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vertical = 0; vertical < size; vertical++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j
        const upward = ((right + 1) & 2) === 0
        const y = upward ? size - 1 - vertical : vertical
        if (!fixed[y][x] && i < words.length * 8) { modules[y][x] = ((words[i >>> 3] >>> (7 - (i & 7))) & 1) === 1; i++ }
      }
    }
  }
}

const masks = [(x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, x => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => x * y % 2 + x * y % 3 === 0,
  (x, y) => (x * y % 2 + x * y % 3) % 2 === 0, (x, y) => ((x + y) % 2 + x * y % 3) % 2 === 0]
function applyMask(state, mask) {
  const { size, modules, fixed } = state
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fixed[y][x] && masks[mask](x, y)) modules[y][x] = !modules[y][x]
}

// The four penalty rules of the standard: runs, 2×2 blocks, finder-like patterns, and the balance of dark and light.
function penalty({ size, modules }) {
  let score = 0
  const line = get => {
    let run = 1
    for (let i = 1; i <= size; i++) {
      if (i < size && get(i) === get(i - 1)) { run++; continue }
      if (run >= 5) score += run - 2
      run = 1
    }
    const cells = Array.from({ length: size }, (_, i) => get(i))
    for (let i = 0; i + 7 <= size; i++) {
      const core = cells[i] && !cells[i + 1] && cells[i + 2] && cells[i + 3] && cells[i + 4] && !cells[i + 5] && cells[i + 6]
      if (!core) continue
      const before = i < 4 || cells.slice(i - 4, i).every(cell => !cell)
      const after = i + 11 > size || cells.slice(i + 7, i + 11).every(cell => !cell)
      if ((i >= 4 && before) || (i + 11 <= size && after)) score += 40
    }
  }
  for (let y = 0; y < size; y++) line(x => modules[y][x])
  for (let x = 0; x < size; x++) line(y => modules[y][x])
  for (let y = 0; y + 1 < size; y++) for (let x = 0; x + 1 < size; x++) {
    const c = modules[y][x]
    if (c === modules[y][x + 1] && c === modules[y + 1][x] && c === modules[y + 1][x + 1]) score += 3
  }
  const dark = modules.flat().filter(Boolean).length
  score += Math.floor(Math.abs(dark * 20 - size * size * 10) / (size * size)) * 10
  return score
}

// The modules of the code for this text: an array of rows of booleans (true is dark).
export function qrModules(text) {
  const bytes = [...Buffer.from(String(text), 'utf8')]
  const version = versions.findIndex((spec, v) => spec && 4 + (v < 10 ? 8 : 16) + bytes.length * 8 <= spec.blocks.reduce((sum, n) => sum + n, 0) * 8)
  if (version < 1) throw new Error('二维码装不下这么长的内容。')
  const words = codewords(bytes, version)
  let best = null
  for (let mask = 0; mask < 8; mask++) {
    const state = matrix(version)
    drawFormat(state, mask)
    place(state, words)
    applyMask(state, mask)
    const score = penalty(state)
    if (!best || score < best.score) best = { score, modules: state.modules, mask, version }
  }
  return best
}

// The code as an SVG picture with the usual four-module quiet zone.
export function qrSvg(text, { scale = 6 } = {}) {
  const { modules } = qrModules(text)
  const size = modules.length + 8
  let path = ''
  modules.forEach((row, y) => row.forEach((dark, x) => { if (dark) path += 'M' + (x + 4) + ' ' + (y + 4) + 'h1v1h-1z' }))
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + size + ' ' + size + '" width="' + size * scale + '" height="' + size * scale +
    '" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="' + path + '" fill="#000"/></svg>'
}
