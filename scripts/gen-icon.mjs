// Generates CommitOrbit icons (PNG + PNG-wrapped ICO) using only Node built-ins.
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const outDir = path.resolve(__dirname, '../src-tauri/icons')
fs.mkdirSync(outDir, { recursive: true })

const crcTable = new Uint32Array(256).map((_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
function crc32(buf) {
  let c = 0xffffffff
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(td))
  return Buffer.concat([len, td, crc])
}

function renderPng(size) {
  const bg = [10, 11, 13]
  const teal = [43, 184, 168]
  const bright = [94, 234, 212]
  const cx = size / 2, cy = size / 2
  const raw = Buffer.alloc((size * 4 + 1) * size)
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0
    for (let x = 0; x < size; x++) {
      // Rotate ellipse orbit by -25 degrees
      const dx = x - cx, dy = y - cy
      const cos = Math.cos(-0.436), sin = Math.sin(-0.436)
      const rx = dx * cos - dy * sin
      const ry = dx * sin + dy * cos
      const ex = rx / (size * 0.36), ey = ry / (size * 0.2)
      const distEll = Math.abs(Math.hypot(ex, ey) - 1)
      const ringThick = 1.6 / (size * 0.2)
      const distCenter = Math.hypot(dx, dy) / (size * 0.145)
      let col = bg
      if (distEll < ringThick) col = teal
      if (distCenter < 1) col = teal
      if (distCenter < 0.55) col = bright
      const i = y * (size * 4 + 1) + 1 + x * 4
      raw[i] = col[0]; raw[i + 1] = col[1]; raw[i + 2] = col[2]; raw[i + 3] = 255
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

const png32 = renderPng(32)
const png128 = renderPng(128)
const png256 = renderPng(256)
fs.writeFileSync(path.join(outDir, '32x32.png'), png32)
fs.writeFileSync(path.join(outDir, '128x128.png'), png128)
fs.writeFileSync(path.join(outDir, 'icon.png'), png256)

// ICO with PNG-compressed 256x256 entry (Vista+ supported)
const header = Buffer.alloc(6)
header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(1, 4)
const entry = Buffer.alloc(16)
entry[0] = 0; entry[1] = 0 // 256
entry[2] = 0; entry[3] = 0
entry.writeUInt16LE(1, 4); entry.writeUInt16LE(32, 6)
entry.writeUInt32LE(png256.length, 8); entry.writeUInt32LE(22, 12)
fs.writeFileSync(path.join(outDir, 'icon.ico'), Buffer.concat([header, entry, png256]))
console.log('Icons generated in', outDir)
