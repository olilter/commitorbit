/* ==========================================================================
   CommitOrbit · 星轨 —— 品牌标识单一来源（设计网格 32×32）
   --------------------------------------------------------------------------
   本文件是图标几何的唯一真实来源。scripts/gen-icons.mjs 从它读取同一份参数，
   生成 src-tauri/icons/ 下的全部 PNG / ICO 以及 public/favicon.svg，
   因此顶栏 logo、窗口图标、任务栏图标、网页 favicon 永远保持一致。
   改图标只改这里，然后跑 `npm run gen:icons`。
   ========================================================================== */

export const GRID = 32

/** 画板底：圆角矩形，四周留透明边距（Windows / macOS 图标安全区） */
export const PLATE = {
  inset: 1.5, // 四周透明留白（设计单位）
  radius: 7, // 圆角半径
  fillTop: '#161b25', // 顶部略亮
  fillBottom: '#0d1016', // 底部略暗
  stroke: '#33405a', // 1px 描边，保证深色任务栏上轮廓可见
  strokeWidth: 1
}

/** 星轨：倾斜椭圆环 */
export const ORBIT = {
  cx: 16,
  cy: 16,
  rx: 10.2,
  ry: 5.8,
  rotate: -25, // 度
  color: '#2bb8a8',
  strokeWidth: 2.4
}

/** 中心节点：HEAD */
export const CORE = {
  cx: 16,
  cy: 16,
  r: 3.9,
  color: '#5eead4'
}

/** 卫星节点：一颗在轨提交（琥珀 = 评审 / 标签语义） */
export const SATELLITE = {
  t: -40, // 椭圆参数角（度）
  r: 2.3,
  halo: 3.9, // 与轨道环同色的底挖一圈，避免和环糊在一起
  color: '#fbbf24'
}

/** 小尺寸（16 / 24px）简化版：去掉卫星、轨道加粗，保证缩到任务栏仍可辨 */
export const SIMPLIFIED = {
  orbit: { rx: 9.4, ry: 5.4, strokeWidth: 3.2 },
  core: { r: 4.5 }
}

/** 需要生成的尺寸；16 / 24 用简化版 */
export const SIZES = [
  { size: 16, simplified: true },
  { size: 24, simplified: true },
  { size: 32, simplified: false },
  { size: 48, simplified: false },
  { size: 64, simplified: false },
  { size: 128, simplified: false },
  { size: 256, simplified: false }
]

/** 写入 ICO 的尺寸档（Windows 需要多档，否则系统自行缩放 256 会发糊） */
export const ICO_SIZES = [16, 24, 32, 48, 64, 256]

/** Tauri bundle.icon 需要的固定文件名 */
export const TAURI_FILES = ['32x32.png', '128x128.png', 'icon.png', 'icon.ico']

/* ── 派生几何（生成器与 SVG 共用，避免手算漂移） ── */

export function satellitePoint() {
  const { cx, cy, rx, ry, rotate } = ORBIT
  const t = (SATELLITE.t * Math.PI) / 180
  const lx = rx * Math.cos(t)
  const ly = ry * Math.sin(t)
  const a = (rotate * Math.PI) / 180
  return {
    x: cx + lx * Math.cos(a) - ly * Math.sin(a),
    y: cy + lx * Math.sin(a) + ly * Math.cos(a)
  }
}

export function resolve(simplified) {
  const orbit = simplified ? { ...ORBIT, ...SIMPLIFIED.orbit } : ORBIT
  const core = simplified ? { ...CORE, ...SIMPLIFIED.core } : CORE
  return { orbit, core, satellite: simplified ? null : SATELLITE }
}

/** 生成与栅格化结果完全一致的 SVG（顶栏 logo / favicon 用） */
export function toSvg({ simplified = false, size = GRID } = {}) {
  const { orbit, core, satellite } = resolve(simplified)
  const p = PLATE
  const w = GRID - p.inset * 2
  const sat = satellite ? satellitePoint() : null
  const id = simplified ? 'co-s' : 'co'
  const lines = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${GRID} ${GRID}" fill="none" role="img" aria-label="CommitOrbit">`,
    `  <title>CommitOrbit · 星轨</title>`,
    `  <defs>`,
    `    <linearGradient id="${id}-g" x1="0" y1="0" x2="0" y2="1">`,
    `      <stop offset="0" stop-color="${p.fillTop}"/>`,
    `      <stop offset="1" stop-color="${p.fillBottom}"/>`,
    `    </linearGradient>`,
    `  </defs>`,
    `  <rect x="${p.inset}" y="${p.inset}" width="${w}" height="${w}" rx="${p.radius}" fill="url(#${id}-g)" stroke="${p.stroke}" stroke-width="${p.strokeWidth}"/>`,
    `  <ellipse cx="${orbit.cx}" cy="${orbit.cy}" rx="${orbit.rx}" ry="${orbit.ry}" transform="rotate(${orbit.rotate} ${orbit.cx} ${orbit.cy})" stroke="${orbit.color}" stroke-width="${orbit.strokeWidth}"/>`
  ]
  if (sat) {
    lines.push(
      `  <circle cx="${sat.x.toFixed(2)}" cy="${sat.y.toFixed(2)}" r="${sat.halo}" fill="${p.fillTop}"/>`,
      `  <circle cx="${sat.x.toFixed(2)}" cy="${sat.y.toFixed(2)}" r="${sat.r}" fill="${sat.color}"/>`
    )
  }
  lines.push(
    `  <circle cx="${core.cx}" cy="${core.cy}" r="${core.r}" fill="${core.color}"/>`,
    `</svg>`
  )
  return lines.join('\n')
}
