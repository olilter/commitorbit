#!/usr/bin/env node
/* ==========================================================================
   CommitOrbit · 星轨 —— 图标生成器（零依赖）
   --------------------------------------------------------------------------
   从 src/assets/brand.js 读取唯一几何来源，栅格化输出：
     src-tauri/icons/{16,24,32,48,64,128,256}.png + 32x32.png / 128x128.png / icon.png
     src-tauri/icons/icon.ico      （多档：16/24/32/48/64/256，PNG 负载）
     public/favicon.svg            （与 PNG 同一份几何）
     .workbuddy/tmp/icon/preview.png（各尺寸在深/浅任务栏上的对照，供人工复核）
   用法：node scripts/gen-icons.mjs
   ========================================================================== */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'
import {
  GRID,
  PLATE,
  SIZES,
  ICO_SIZES,
  satellitePoint,
  resolve,
  toSvg
} from '../src/assets/brand.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const ICON_DIR = join(ROOT, 'src-tauri', 'icons')
const PUBLIC_DIR = join(ROOT, 'public')
const PREVIEW_DIR = join(ROOT, '.workbuddy', 'tmp', 'icon')

/* ── 颜色工具 ── */
const hexToRgb = (h) => {
  const s = h.replace('#', '')
  return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16)]
}
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t)

const PLATE_TOP = hexToRgb(PLATE.fillTop)
const PLATE_BOTTOM = hexToRgb(PLATE.fillBottom)
const PLATE_STROKE = hexToRgb(PLATE.stroke)
const plateFillAt = (y) => {
  const t = Math.min(1, Math.max(0, (y - PLATE.inset) / (GRID - PLATE.inset * 2)))
  return mix(PLATE_TOP, PLATE_BOTTOM, t)
}

/* ── 有向距离：圆角矩形 ── */
const sdRoundRect = (px, py, cx, cy, halfW, halfH, r) => {
  const qx = Math.abs(px - cx) - (halfW - r)
  const qy = Math.abs(py - cy) - (halfH - r)
  const ox = Math.max(qx, 0)
  const oy = Math.max(qy, 0)
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r
}

/* ── 有向距离：旋转椭圆（隐式函数 + 梯度归一化，一阶近似足够做描边宽度） ── */
const makeEllipse = ({ cx, cy, rx, ry, rotate }) => {
  const a = (rotate * Math.PI) / 180
  const cos = Math.cos(a)
  const sin = Math.sin(a)
  return (px, py) => {
    const dx = px - cx
    const dy = py - cy
    // 逆变换到椭圆局部坐标
    const lx = cos * dx + sin * dy
    const ly = -sin * dx + cos * dy
    const u = lx / rx
    const v = ly / ry
    const k = Math.hypot(u, v)
    if (k < 1e-6) return -Math.min(rx, ry)
    const grad = Math.hypot(u / rx, v / ry) / k
    return (k - 1) / grad
  }
}

/**
 * 渲染指定尺寸的图标，返回 RGBA 预乘缓冲。
 * 超采样 SS×SS 后做盒式滤波，得到干净的边缘抗锯齿。
 */
function render(size, simplified, ss = 5) {
  const { orbit, core, satellite } = resolve(simplified)
  // satellitePoint() 只给坐标，半径 / 挖空圈 / 颜色要合并回 SATELLITE 配置
  const sat = satellite ? { ...satellite, ...satellitePoint() } : null
  const orbitSd = makeEllipse(orbit)
  const scale = size / GRID
  const W = size * ss
  const acc = new Float64Array(size * size * 4)

  const halfW = (GRID - PLATE.inset * 2) / 2
  const c = GRID / 2

  for (let sy = 0; sy < W; sy++) {
    for (let sx = 0; sx < W; sx++) {
      // 采样点（设计单位）
      const px = (sx + 0.5) / ss / scale
      const py = (sy + 0.5) / ss / scale

      let r = 0
      let g = 0
      let b = 0
      let a = 0

      const plateSd = sdRoundRect(px, py, c, c, halfW, halfW, PLATE.radius)
      if (plateSd < 0) {
        a = 255
        if (plateSd > -PLATE.strokeWidth / 2) {
          ;[r, g, b] = PLATE_STROKE
        } else {
          ;[r, g, b] = plateFillAt(py)
        }

        // 星轨环
        const od = Math.abs(orbitSd(px, py))
        if (od < orbit.strokeWidth / 2) {
          ;[r, g, b] = hexToRgb(orbit.color)
        }

        // 卫星节点：先挖一圈底色，再画琥珀核
        if (sat) {
          const ds = Math.hypot(px - sat.x, py - sat.y)
          if (ds < sat.halo) {
            ;[r, g, b] = plateFillAt(py)
          }
          if (ds < sat.r) {
            ;[r, g, b] = hexToRgb(sat.color)
          }
        }

        // 中心节点
        if (Math.hypot(px - core.cx, py - core.cy) < core.r) {
          ;[r, g, b] = hexToRgb(core.color)
        }
      }

      if (a > 0) {
        const ox = Math.floor(sx / ss)
        const oy = Math.floor(sy / ss)
        const i = (oy * size + ox) * 4
        acc[i] += r * (a / 255)
        acc[i + 1] += g * (a / 255)
        acc[i + 2] += b * (a / 255)
        acc[i + 3] += a
      }
    }
  }

  const n = ss * ss
  const out = Buffer.alloc(size * size * 4)
  for (let i = 0; i < size * size; i++) {
    const A = acc[i * 4 + 3] / n
    if (A > 0.5) {
      // 反预乘
      out[i * 4] = Math.round(acc[i * 4] / n / (A / 255))
      out[i * 4 + 1] = Math.round(acc[i * 4 + 1] / n / (A / 255))
      out[i * 4 + 2] = Math.round(acc[i * 4 + 2] / n / (A / 255))
      out[i * 4 + 3] = Math.round(A)
    }
  }
  return out
}

/* ── PNG 编码 ── */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()
const crc32 = (buf) => {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
const chunk = (type, data) => {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}
function encodePng(width, rgba, height = width) {
  const size = width
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  const stride = width * 4 + 1
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0
    rgba.copy(raw, y * stride + 1, y * size * 4, (y + 1) * size * 4)
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

/* ── ICO 编码（多档，PNG 负载，Vista+ 支持） ── */
function encodeIco(entries) {
  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2) // type = icon
  header.writeUInt16LE(entries.length, 4)
  const dir = Buffer.alloc(16 * entries.length)
  let offset = 6 + dir.length
  entries.forEach((e, i) => {
    const o = i * 16
    dir[o] = e.size >= 256 ? 0 : e.size
    dir[o + 1] = e.size >= 256 ? 0 : e.size
    dir[o + 2] = 0 // 调色板数
    dir[o + 3] = 0 // 保留
    dir.writeUInt16LE(1, o + 4) // planes
    dir.writeUInt16LE(32, o + 6) // bpp
    dir.writeUInt32LE(e.png.length, o + 8)
    dir.writeUInt32LE(offset, o + 12)
    offset += e.png.length
  })
  return Buffer.concat([header, dir, ...entries.map((e) => e.png)])
}

/* ── 预览图：各尺寸贴到深 / 浅任务栏色带上 ── */
function buildPreview(rendered) {
  const PAD = 24
  const CELL = 96
  const sizes = [16, 24, 32, 48, 64, 128, 256]
  const shown = sizes.filter((s) => rendered.has(s))
  const rowW = PAD * 2 + shown.length * CELL
  const bandH = 120
  const H = PAD + bandH * 2 + PAD + 40
  const W = Math.max(rowW, 520)
  const buf = Buffer.alloc(W * H * 4)
  const fill = (x, y, [r, g, b]) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return
    const i = (y * W + x) * 4
    buf[i] = r
    buf[i + 1] = g
    buf[i + 2] = b
    buf[i + 3] = 255
  }
  const bands = [
    { y: PAD, color: [28, 28, 28] }, // Windows 深色任务栏
    { y: PAD + bandH, color: [232, 234, 237] } // Windows 浅色任务栏
  ]
  for (const band of bands) {
    for (let y = 0; y < bandH; y++) for (let x = 0; x < W; x++) fill(x, band.y + y, band.color)
    shown.forEach((s, idx) => {
      const rgba = rendered.get(s)
      // 预览里大图缩小显示，避免撑爆画布
      const disp = Math.min(s, 80)
      const ox = PAD + idx * CELL + Math.round((CELL - disp) / 2)
      const oy = band.y + Math.round((bandH - disp) / 2)
      for (let y = 0; y < disp; y++) {
        for (let x = 0; x < disp; x++) {
          const si = (Math.floor((y * s) / disp) * s + Math.floor((x * s) / disp)) * 4
          const a = rgba[si + 3] / 255
          if (a <= 0) continue
          const di = ((oy + y) * W + ox + x) * 4
          for (let k = 0; k < 3; k++) {
            buf[di + k] = Math.round(rgba[si + k] * a + buf[di + k] * (1 - a))
          }
          buf[di + 3] = 255
        }
      }
    })
  }
  // 底部一条说明色带
  for (let y = PAD + bandH * 2 + 8; y < H - PAD + 8; y++) {
    for (let x = 0; x < W; x++) fill(x, y, [18, 21, 28])
  }
  return { W, H, buf }
}

/* ── 主流程 ── */
mkdirSync(ICON_DIR, { recursive: true })
mkdirSync(PUBLIC_DIR, { recursive: true })
mkdirSync(PREVIEW_DIR, { recursive: true })

const rendered = new Map()
const pngs = new Map()
for (const { size, simplified } of SIZES) {
  const rgba = render(size, simplified)
  rendered.set(size, rgba)
  pngs.set(size, encodePng(size, rgba))
}

const written = []
const write = (dir, name, data) => {
  writeFileSync(join(dir, name), data)
  written.push(`${name} (${data.length} B)`)
}
for (const [size, png] of pngs) write(ICON_DIR, `${size}x${size}.png`, png)
write(ICON_DIR, 'icon.png', pngs.get(256))
write(
  ICON_DIR,
  'icon.ico',
  encodeIco(ICO_SIZES.map((s) => ({ size: s, png: pngs.get(s) })))
)
write(PUBLIC_DIR, 'favicon.svg', toSvg({ simplified: false, size: 64 }))
mkdirSync(join(ROOT, 'src', 'assets'), { recursive: true })
writeFileSync(join(ROOT, 'src', 'assets', 'brand-mark.svg'), toSvg({ simplified: false, size: 64 }))

const pv = buildPreview(rendered)
writeFileSync(join(PREVIEW_DIR, 'preview.png'), encodePng(pv.W, Buffer.from(pv.buf), pv.H))

console.log('图标已生成：')
for (const w of written) console.log('  ' + w)
console.log(`  preview.png (${pv.W}x${pv.H})`)
console.log(`ICO 档位：${ICO_SIZES.join(' / ')}`)
