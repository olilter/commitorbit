// 泳道调色板与邻居感知挑色的约束校验（纯 Node，无副作用，不写任何仓库）
//   node --experimental-strip-types scripts/check-palette.mjs
// 校验内容：
//   1. 非主线色位与画布语义色的 OKLab 色差 ≥ 12（分支线不能长得像预检弧）
//   2. 全部色位对画布底色 #0d0f14 对比度 ≥ 4.5:1
//   3. 调色板内部 < 10 的近色对数量不超过 2（挑色靠"与近邻比较"避开它们，不是全局两两可辨）
//   4. 确定性随机仓库 + 增量刷新：相邻泳道撞色对 = 0、主线色泄漏 = 0、语义撞车节点 = 0、旧节点零变化
// 章鱼形态（8~16 条并发分支）只报告不断言：新开泳道时看不到稍后才出现的相邻槽位，是挑色算法的已知边界。
import {
  PALETTE,
  createLayoutState,
  appendLayout,
  laneColorDist
} from '../src/core/layout.ts'

/** 画布语义色，复制自 src/render/GraphRenderer.ts 的 REL_COLORS 与虚拟节点/高亮用色（该文件依赖 DOM，不能在此导入）。 */
const SEMANTIC = {
  open: '#2bb8a8', // 主线青 = PALETTE[0]
  reviewing: '#fbbf24', // 评审琥珀 / 标签
  conflict: '#f87171', // 冲突红
  clean: '#34d399', // 可干净合并绿
  worktree: '#5eead4', // 未提交青
  ancestor: '#f8fafc' // 共同祖先白
}
const CANVAS_BG = '#0d0f14'
const SEMANTIC_MIN = 12
const CONTRAST_MIN = 4.5
const NEAR_WINDOW = 3
const COLLIDE_DIST = 8
const MAX_NEAR_PAIRS = 2

const failures = []
const check = (ok, label, detail) => {
  console.log(`${ok ? '  ✅' : '  ❌'} ${label}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures.push(label)
}

const srgbToLinear = (c) => {
  const v = c / 255
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
}
const luminance = (hex) => {
  const r = srgbToLinear(parseInt(hex.slice(1, 3), 16))
  const g = srgbToLinear(parseInt(hex.slice(3, 5), 16))
  const b = srgbToLinear(parseInt(hex.slice(5, 7), 16))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const contrast = (a, b) => {
  const la = luminance(a)
  const lb = luminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

console.log('=== 1. 与画布语义色的距离（非主线色位） ===')
for (const [name, hex] of Object.entries(SEMANTIC)) {
  let min = Infinity
  let who = ''
  for (let i = 1; i < PALETTE.length; i++) {
    const d = laneColorDist(PALETTE[i], hex)
    if (d < min) {
      min = d
      who = PALETTE[i]
    }
  }
  check(min >= SEMANTIC_MIN, `语义色 ${name} ${hex}`, `最小 ΔE ${min.toFixed(2)}（${who}）`)
}
const mainVsClean = laneColorDist(PALETTE[0], SEMANTIC.clean)
console.log(
  `  ℹ️ 主线青与可干净合并绿 ΔE ${mainVsClean.toFixed(2)}（主线青本身就是 open 语义色，靠线型与徽章区分，不作断言）`
)

console.log('\n=== 2. 对画布底色的对比度 ===')
{
  let min = Infinity
  let who = ''
  for (const hex of PALETTE) {
    const c = contrast(hex, CANVAS_BG)
    if (c < min) {
      min = c
      who = hex
    }
  }
  check(min >= CONTRAST_MIN, `全部 ${PALETTE.length} 个色位 ≥ ${CONTRAST_MIN}:1`, `最低 ${min.toFixed(2)}:1（${who}）`)
}

console.log('\n=== 3. 调色板内部近色对 ===')
{
  const near = []
  for (let i = 0; i < PALETTE.length; i++) {
    for (let j = i + 1; j < PALETTE.length; j++) {
      const d = laneColorDist(PALETTE[i], PALETTE[j])
      if (d < 10) near.push({ i, j, d })
    }
  }
  near.sort((a, b) => a.d - b.d)
  for (const p of near) {
    console.log(`  · idx ${p.i} ${PALETTE[p.i]} vs idx ${p.j} ${PALETTE[p.j]} ΔE ${p.d.toFixed(2)}`)
  }
  check(
    near.length <= MAX_NEAR_PAIRS,
    `ΔE < 10 的色对 ≤ ${MAX_NEAR_PAIRS}`,
    `实际 ${near.length} 对；挑色靠与近邻比较避开它们`
  )
}

// ── 确定性随机仓库生成（子先父后，与 appendLayout 契约一致） ──
let seq = 0
function makeRepo(build) {
  seq = 0
  const commits = []
  const mk = (parents, subject) => {
    const sha = (seq++).toString(16).padStart(40, '0')
    commits.push({ sha, parents, author: 'a', time: seq, subject: subject || `c${seq}` })
    return sha
  }
  const head = build(mk)
  return { commits: commits.slice().reverse(), head }
}
function lcg(seed) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 4294967296
  }
}
function genRepo(seed, { rounds, maxOpen, branchP = 0.22, mergeP = 0.5, len = 2 }) {
  const r = lcg(seed)
  return makeRepo((mk) => {
    let main = mk([])
    const open = []
    for (let i = 0; i < rounds; i++) {
      const roll = r()
      if (roll < mergeP) main = mk([main])
      else if (roll < mergeP + branchP && open.length < maxOpen) open.push({ sha: mk([main]), n: 0 })
      else if (open.length) {
        const idx = Math.floor(r() * open.length)
        const b = open[idx]
        if (b.n >= len + Math.floor(r() * 3)) {
          open.splice(idx, 1)
          main = mk([main, b.sha])
        } else {
          b.sha = mk([b.sha])
          b.n++
        }
      } else main = mk([main])
    }
    return main
  })
}

const semanticBad = PALETTE.map((hex, i) =>
  i === 0 ? false : Object.values(SEMANTIC).some((s) => laneColorDist(hex, s) < 10)
)

/** 相邻泳道（±NEAR_WINDOW）且屏幕位置接近（|index 差| ≤ NEAR_WINDOW）的节点对里色差 < COLLIDE_DIST 的对数。 */
function measure(st) {
  const nodes = st.nodes.filter(Boolean).filter((n) => !n.virtual)
  const byLane = new Map()
  for (const n of nodes) {
    if (!byLane.has(n.lane)) byLane.set(n.lane, [])
    byLane.get(n.lane).push(n)
  }
  const badPairs = new Set()
  let minD = Infinity
  for (const n of nodes) {
    for (let d = 1; d <= NEAR_WINDOW; d++) {
      for (const lane of [n.lane - d, n.lane + d]) {
        const arr = byLane.get(lane)
        if (!arr) continue
        for (const m of arr) {
          if (Math.abs(m.index - n.index) > NEAR_WINDOW) continue
          const dd = laneColorDist(PALETTE[n.colorIdx], PALETTE[m.colorIdx])
          if (dd < minD) minD = dd
          if (dd < COLLIDE_DIST) {
            badPairs.add(n.colorIdx < m.colorIdx ? `${n.colorIdx}-${m.colorIdx}` : `${m.colorIdx}-${n.colorIdx}`)
          }
        }
      }
    }
  }
  let leak = 0
  let semHit = 0
  for (const n of nodes) {
    if (n.colorIdx === 0 && n.lane !== st.mainLane) leak++
    if (semanticBad[n.colorIdx]) semHit++
  }
  return { bad: badPairs.size, leak, semHit, minD: minD === Infinity ? 100 : minD }
}

function layout(repo) {
  const refs = [{ name: 'main', fullName: 'refs/heads/main', sha: repo.head, kind: 'branch', isHead: true }]
  const st = createLayoutState(refs, 'main', 'orbit')
  appendLayout(st, repo.commits, refs, 'main')
  return { st, refs }
}

console.log('\n=== 4. 60 个确定性随机仓库：首次布局 ===')
{
  let bad = 0
  let leak = 0
  let semHit = 0
  let minD = Infinity
  for (let seed = 1; seed <= 60; seed++) {
    const { st } = layout(genRepo(seed, { rounds: 25, maxOpen: 4 }))
    const m = measure(st)
    bad += m.bad
    leak += m.leak
    semHit += m.semHit
    if (m.minD < minD) minD = m.minD
  }
  check(bad === 0, '相邻泳道撞色对 = 0', `实际 ${bad}，最小相邻 ΔE ${minD.toFixed(1)}`)
  check(leak === 0, '主线色泄漏到非主线泳道 = 0', `实际 ${leak}`)
  check(semHit === 0, '语义撞车节点 = 0', `实际 ${semHit}`)
}

console.log('\n=== 5. 增量刷新（前插 6 个提交，带 laneHints） ===')
{
  let bad = 0
  let laneChanged = 0
  let colorChanged = 0
  for (let seed = 1; seed <= 60; seed++) {
    const repo = genRepo(seed, { rounds: 25, maxOpen: 4 })
    const { st: st1 } = layout(repo)
    const before = new Map()
    const hints = new Map()
    for (let i = 0; i < st1.count; i++) {
      const n = st1.nodes[i]
      if (!n || n.virtual) continue
      before.set(n.sha, { lane: n.lane, colorIdx: n.colorIdx })
      hints.set(n.sha, { lane: n.lane, colorIdx: n.colorIdx })
    }
    const extra = []
    let k = 0
    const mk2 = (parents) => {
      const sha = 'f'.repeat(38) + (k++).toString(16).padStart(2, '0')
      extra.push({ sha, parents, author: 'a', time: 9000 + k, subject: `n${k}` })
      return sha
    }
    // 主链前进 3 个 + 侧链 2 个 + 一个 merge 收口，覆盖 merge 父提交的颜色继承路径
    const n1 = mk2([repo.head])
    const n2 = mk2([n1])
    const n3 = mk2([n2])
    const s1 = mk2([n3])
    const s2 = mk2([s1])
    const head = mk2([n3, s2])
    // appendLayout 要求子先父后：新建链整体反序后前插到旧提交之前
    const refs = [{ name: 'main', fullName: 'refs/heads/main', sha: head, kind: 'branch', isHead: true }]
    const st2 = createLayoutState(refs, 'main', 'orbit')
    appendLayout(st2, [...extra.slice().reverse(), ...repo.commits], refs, 'main', hints)
    bad += measure(st2).bad
    for (let i = 0; i < st2.count; i++) {
      const n = st2.nodes[i]
      const old = n && !n.virtual ? before.get(n.sha) : null
      if (!old) continue
      if (old.lane !== n.lane) laneChanged++
      if (old.colorIdx !== n.colorIdx) colorChanged++
    }
  }
  check(bad === 0, '刷新后相邻撞色对 = 0', `实际 ${bad}`)
  check(laneChanged === 0 && colorChanged === 0, '旧节点泳道 / 颜色零变化', `lane 变化 ${laneChanged}，颜色变化 ${colorChanged}`)
}

console.log('\n=== 6. 章鱼形态与快建快并（断言：极端多分支仓库也必须零撞色） ===')
// 章鱼形态（多条并发分支长期共存）与「快建快并」（提交周期短、槽位频繁释放与复用）。
// 后者曾暴露旧算法的同色相邻边界：新开槽挑色时刚释放的槽位是 null，看不到前几行仍在屏上的节点；
// 修复后由 recentMinColorDist 回扫最近 RECENT_ROWS 行补齐邻居集合，这里改为断言防退化。
for (const shape of [
  { name: '章鱼·8 条并发分支', rounds: 3000, maxOpen: 8, branchP: 0.22, mergeP: 0.5, len: 2 },
  { name: '章鱼·16 条并发分支', rounds: 2000, maxOpen: 16, branchP: 0.22, mergeP: 0.5, len: 2 },
  { name: '快建快并·8 并发 branchP.22 mergeP.1 len1', rounds: 2000, maxOpen: 8, branchP: 0.22, mergeP: 0.1, len: 1 },
  { name: '快建快并·8 并发 branchP.22 mergeP.1 len2', rounds: 2000, maxOpen: 8, branchP: 0.22, mergeP: 0.1, len: 2 },
  { name: '快建快并·8 并发 branchP.4 mergeP.3 len5', rounds: 2000, maxOpen: 8, branchP: 0.4, mergeP: 0.3, len: 5 },
  { name: '快建快并·24 并发 branchP.22 mergeP.1 len1', rounds: 2000, maxOpen: 24, branchP: 0.22, mergeP: 0.1, len: 1 },
  { name: '快建快并·32 并发 branchP.22 mergeP.1 len5', rounds: 2000, maxOpen: 32, branchP: 0.22, mergeP: 0.1, len: 5 },
  { name: '快建快并·32 并发 branchP.22 mergeP.3 len1', rounds: 2000, maxOpen: 32, branchP: 0.22, mergeP: 0.3, len: 1 }
]) {
  let badSeeds = 0
  let minD = Infinity
  for (let seed = 1; seed <= 60; seed++) {
    const { st } = layout(genRepo(seed * 7919 + shape.rounds, shape))
    const m = measure(st)
    if (m.bad) badSeeds++
    if (m.minD < minD) minD = m.minD
  }
  check(badSeeds === 0, shape.name, `${badSeeds}/60 个种子出现同色相邻，最小相邻 ΔE ${minD.toFixed(1)}`)
}

console.log('')
if (failures.length) {
  console.error(`❌ 调色板校验未通过：${failures.join('；')}`)
  process.exit(1)
}
console.log('✅ 调色板约束与挑色表现全部通过')
