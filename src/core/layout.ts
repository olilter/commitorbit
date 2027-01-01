import type { CompactCommit, RefInfo } from './types'

export type Orientation = 'orbit' | 'compact'

/**
 * 泳道配色。下标 0 是主线孔雀青，它同时就是画布上的 open 语义色（`GraphRenderer` 的 `REL_COLORS.open`）。
 *
 * 其余 13 色在挑选时满足（实测值，改色值后请用 `laneColorDist` 复核）：
 * - 与画布语义色拉开，避免"分支线长得像预检弧"：评审琥珀 `#fbbf24`（14.5）、冲突红 `#f87171`（13.0）、
 *   可干净合并绿 `#34d399`（13.6）、未提交青 `#5eead4`（12.9）、共同祖先白 `#f8fafc`（21.7）、
 *   主线青 `#2bb8a8`（12.0）。语义弧另有线型区分（clean 实线 / conflict 短虚线），配色只需色相不撞。
 *   注意主线青本身与可干净合并绿只有 8.9，这是"主线色 = open 语义色"的固有取舍，靠线型与徽章区分。
 * - 调色板内部两两色差最小 5.8（`#6b8fd6` vs `#9386c4`），另有 1 对 9.0，**不是**任意两色都 ≥
 *   `SAFE_COLOR_DIST`；挑色靠"与左右近邻比较"而非"全局两两可辨"来避开近色对。
 * - 全部色位对 `#0d0f14` 画布底色对比度 ≥ 5.0:1（最低 `#488d93` 5.03:1）。
 *
 * 已知边界曾是一个待根治问题（见下方 `recentMinColorDist`）：新开泳道挑色时只看当前已占用的槽位，
 * 若相邻槽位刚被释放（槽位为空但节点仍画在前几行）或稍后才出现则看不到它。现已通过回扫最近
 * `RECENT_ROWS` 行的已画节点补齐邻居集合，`test:palette` 的「章鱼形态」与「快建快并」形态均为
 * 0 撞色断言。
 */
export const PALETTE = [
  '#2bb8a8', // 孔雀青（主线）
  '#6b8fd6', '#92ac18', '#d88ff5', '#488d93',
  '#9386c4', '#2e9848', '#dca5bc', '#a77972',
  '#cd67b7', '#34c8fd', '#8fa3ff', '#c68206',
  '#b3ac80'
]

function srgbToLinear(c: number): number {
  const v = c / 255
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
}

function oklab(hex: string): [number, number, number] {
  const r = srgbToLinear(parseInt(hex.slice(1, 3), 16))
  const g = srgbToLinear(parseInt(hex.slice(3, 5), 16))
  const b = srgbToLinear(parseInt(hex.slice(5, 7), 16))
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
  ]
}

/** 两个调色板颜色的感知色差（OKLab ΔE × 100）。约 < 8 时人眼难以稳定区分。 */
export function laneColorDist(a: string, b: string): number {
  const A = oklab(a)
  const B = oklab(b)
  return Math.hypot(A[0] - B[0], A[1] - B[1], A[2] - B[2]) * 100
}

/**
 * 预计算的调色板两两色差矩阵（模块级只算一次）。
 * 挑色在布局热路径上，用查表代替实时 OKLab 运算（实测 15 万提交布局开销 0~5%）。
 */
const DIST_MATRIX: Float32Array = (() => {
  const n = PALETTE.length
  const m = new Float32Array(n * n)
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const d = laneColorDist(PALETTE[i], PALETTE[j])
      m[i * n + j] = d
      m[j * n + i] = d
    }
  }
  return m
})()

const PALETTE_SIZE = PALETTE.length
/** 挑色时观察左右各几条泳道。3 覆盖了视觉上会互相比较的近邻范围。 */
const NEAR_WINDOW = 3
/** 与邻居色差达到该值即视为"足够不同"，不再继续加分。 */
const SAFE_COLOR_DIST = 10
/** 本泳道上次用过的颜色可获得的小幅加分，让复用泳道倾向保持原色。 */
const LANE_KEEP_BONUS = 8
/**
 * 挑色回扫最近多少行的已画节点。验收判据是「±3 泳道、±3 行内色差 < 8 算撞色」，
 * 回扫 4 行（含 1 行余量）即可覆盖；节点按 index 递增生成，冲突对中"后出现的那个"总能回扫到前者。
 */
const RECENT_ROWS = 4

export interface LayoutNode {
  index: number
  sha: string
  lane: number
  colorIdx: number
  bx: number
  by: number
  x: number // bx + 拖拽偏移
  y: number
  isMerge: boolean
  isHead: boolean
  isMain: boolean
  tags: string[]
  branches: string[]
  subject: string
  time: number
  virtual?: 'worktree' | 'stash'
}

export interface LayoutEdge {
  childIndex: number
  parentSha: string
  laneFrom: number
  laneTo: number
  colorIdx: number
  isMergeEdge: boolean
}

interface LaneSlot {
  sha: string
  colorIdx: number
}

export interface LayoutState {
  count: number
  orientation: Orientation
  nodes: LayoutNode[]
  edges: LayoutEdge[]
  bySha: Map<string, number>
  childEdges: number[][]
  parentEdges: Map<string, number[]>
  lanes: (LaneSlot | null)[]
  /** 期望父 SHA → 正在等待它的泳道下标集合（避免每次 O(lanes) 线性扫描） */
  laneIndex: Map<string, Set<number>>
  maxLane: number
  colorSeq: number
  /** 各颜色已被分配给泳道的次数（挑色时用于把冷门颜色拉上来，避免总是同几种颜色） */
  colorUse: number[]
  /** 每条泳道最近一次使用的颜色下标（泳道槽位被复用时倾向保持原色） */
  laneLastColor: number[]
  colGap: number
  laneGap: number
  mainLane: number
}

export const ORBIT_SPACING = { colGap: 156, laneGap: 62 }
export const COMPACT_SPACING = { rowGap: 36, laneGap: 22 }

export function createLayoutState(
  refs: RefInfo[],
  defaultBranch: string,
  orientation: Orientation
): LayoutState {
  const isOrbit = orientation === 'orbit'
  const def = refs.find(r => r.kind === 'branch' && r.name === defaultBranch)
  const lanes: (LaneSlot | null)[] = def ? [{ sha: def.sha, colorIdx: 0 }] : []
  const laneIndex = new Map<string, Set<number>>()
  if (def) laneIndex.set(def.sha, new Set([0]))
  return {
    count: 0,
    orientation,
    nodes: [],
    edges: [],
    bySha: new Map(),
    childEdges: [],
    parentEdges: new Map(),
    lanes,
    laneIndex,
    maxLane: 0,
    colorSeq: 1,
    colorUse: new Array(PALETTE_SIZE).fill(0) as number[],
    laneLastColor: [],
    colGap: isOrbit ? ORBIT_SPACING.colGap : COMPACT_SPACING.laneGap,
    laneGap: isOrbit ? ORBIT_SPACING.laneGap : COMPACT_SPACING.rowGap,
    mainLane: 0
  }
}

function setLaneSlot(state: LayoutState, l: number, slot: LaneSlot | null): void {
  const prev = state.lanes[l]
  if (prev && prev.sha !== slot?.sha) {
    const s = state.laneIndex.get(prev.sha)
    if (s) {
      s.delete(l)
      if (s.size === 0) state.laneIndex.delete(prev.sha)
    }
  }
  state.lanes[l] = slot
  if (slot && (!prev || prev.sha !== slot.sha)) {
    let s = state.laneIndex.get(slot.sha)
    if (!s) { s = new Set(); state.laneIndex.set(slot.sha, s) }
    s.add(l)
  }
}

function lanesExpectingSha(state: LayoutState, sha: string): number[] {
  const set = state.laneIndex.get(sha)
  if (!set || set.size === 0) return []
  return Array.from(set).sort((a, b) => a - b)
}

function pickFreeLane(lanes: (LaneSlot | null)[], near: number): number {
  const max = lanes.length
  for (let r = 0; r <= max + 1; r++) {
    const lo = near - r
    const hi = near + r
    if (lo >= 0 && !lanes[lo]) return lo
    if (hi <= max && !lanes[hi]) return hi
  }
  return max
}

/** 候选颜色 ci 与 lane 周围已占用泳道颜色的最小色差；周围无泳道时返回 100（视为完全自由）。 */
function nearMinColorDist(state: LayoutState, lane: number, ci: number): number {
  let minD = Infinity
  const lanes = state.lanes
  for (let d = 1; d <= NEAR_WINDOW; d++) {
    const lo = lane - d
    const hi = lane + d
    const a = lo >= 0 ? lanes[lo] : null
    const b = hi < lanes.length ? lanes[hi] : null
    if (a) {
      const v = DIST_MATRIX[ci * PALETTE_SIZE + a.colorIdx]
      if (v < minD) minD = v
    }
    if (b) {
      const v = DIST_MATRIX[ci * PALETTE_SIZE + b.colorIdx]
      if (v < minD) minD = v
    }
  }
  return minD === Infinity ? 100 : minD
}

/**
 * 最近 RECENT_ROWS 行内、泳道距离 ≤ NEAR_WINDOW 的已画节点颜色的最小色差。
 * 槽位在分支到根 / 并入时会被释放为 null，但那些节点仍在屏上（就在前几行、相邻泳道内），
 * 只看已占用槽位会漏掉它们 → 新分支复用空槽时撞色。这里回扫已画节点补齐邻居集合。
 * 返回 Infinity 表示最近窗口内没有邻居节点。
 */
function recentMinColorDist(state: LayoutState, row: number, lane: number, ci: number): number {
  let minD = Infinity
  const nodes = state.nodes
  const from = row - RECENT_ROWS
  for (let j = from > 0 ? from : 0; j < row; j++) {
    const n = nodes[j]
    if (!n || n.virtual) continue
    const dl = n.lane - lane
    if (dl > NEAR_WINDOW || dl < -NEAR_WINDOW) continue
    const v = DIST_MATRIX[ci * PALETTE_SIZE + n.colorIdx]
    if (v < minD) minD = v
  }
  return minD
}

/**
 * 为新开的泳道挑颜色：优先保证与左右近邻泳道颜色可辨，其次避免主线色与冷门色扎堆。
 *
 * - 下标 0（主线青）永不分给非主线泳道，避免"分支长得像主干"。
 * - `prefer` 是优先沿用的颜色（merge 父提交继承子节点颜色、本泳道上次的颜色）；
 *   只有当它既与已占用槽位、又与最近几行已画节点都不撞色时才直接沿用。
 * - `row` 是当前提交的 index，用于回扫最近 `RECENT_ROWS` 行的已画节点（覆盖槽位刚释放的情形）。
 * - 评分先看"与邻居的最小色差"（封顶 SAFE_COLOR_DIST），再减去已用次数、加上沿用加分。
 */
function pickLaneColor(state: LayoutState, lane: number, prefer: number | null, row: number): number {
  const use = state.colorUse
  if (prefer !== null && prefer !== 0 &&
      nearMinColorDist(state, lane, prefer) >= SAFE_COLOR_DIST &&
      recentMinColorDist(state, row, lane, prefer) >= SAFE_COLOR_DIST) {
    use[prefer] = (use[prefer] ?? 0) + 1
    state.laneLastColor[lane] = prefer
    state.colorSeq++
    return prefer
  }
  const prev = state.laneLastColor[lane]
  let best = 1
  let bestScore = -Infinity
  for (let ci = 1; ci < PALETTE_SIZE; ci++) {
    const slotD = nearMinColorDist(state, lane, ci)
    const recentD = recentMinColorDist(state, row, lane, ci)
    let minD = slotD < recentD ? slotD : recentD
    if (minD > SAFE_COLOR_DIST) minD = SAFE_COLOR_DIST
    const score = minD * 100 - use[ci] * 1.5 + (prev === ci ? LANE_KEEP_BONUS : 0)
    if (score > bestScore) {
      bestScore = score
      best = ci
    }
  }
  use[best] = (use[best] ?? 0) + 1
  state.laneLastColor[lane] = best
  state.colorSeq++
  return best
}

export function appendLayout(
  state: LayoutState,
  commits: CompactCommit[],
  refs: RefInfo[],
  defaultBranch: string,
  hints?: Map<string, { lane: number; colorIdx: number }>
): void {
  const refsBySha = new Map<string, { branches: string[]; tags: string[] }>()
  for (const r of refs) {
    let entry = refsBySha.get(r.sha)
    if (!entry) {
      entry = { branches: [], tags: [] }
      refsBySha.set(r.sha, entry)
    }
    if (r.kind === 'tag' || r.kind === 'stash') entry.tags.push(r.name)
    else entry.branches.push(r.name)
  }

  const isOrbit = state.orientation === 'orbit'
  const n0 = state.count
  const lanes = state.lanes

  // 预留旧节点的提示泳道，避免前插的新节点抢占导致旧节点换道
  const reservedLanes = new Map<number, number>()
  if (hints) {
    for (const c of commits) {
      if (c.virtual || state.bySha.has(c.sha)) continue
      const h = hints.get(c.sha)
      if (h) reservedLanes.set(h.lane, (reservedLanes.get(h.lane) || 0) + 1)
    }
  }
  const pickFreeForNew = (near: number): number => {
    for (let r = 0; r <= lanes.length + 20; r++) {
      for (const cand of [near - r, near + r]) {
        if (cand >= 0 && !lanes[cand] && !(reservedLanes.get(cand) ?? 0)) return cand
      }
    }
    return pickFreeLane(lanes, near)
  }
  const consumeHint = (sha: string) => {
    const h = hints?.get(sha)
    if (!h) return
    const left = (reservedLanes.get(h.lane) || 1) - 1
    if (left <= 0) reservedLanes.delete(h.lane)
    else reservedLanes.set(h.lane, left)
  }

  let stashSeq = 0
  for (let k = 0; k < commits.length; k++) {
    const c = commits[k]
    const i = n0 + k

    // 虚拟节点（工作区 / Stash）独立成行，不占用也不污染真实提交的 lanes 状态机
    if (c.virtual) {
      state.bySha.set(c.sha, i)
      const lane = c.virtual === 'worktree' ? state.mainLane : 1 + (stashSeq++ % 3)
      const colorIdx = c.virtual === 'worktree' ? 0 : 2
      const bx = isOrbit ? -i * state.colGap : lane * state.colGap
      const by = isOrbit ? lane * state.laneGap : i * state.laneGap
      state.nodes[i] = {
        index: i,
        sha: c.sha,
        lane,
        colorIdx,
        bx,
        by,
        x: bx,
        y: by,
        isMerge: false,
        isHead: false,
        isMain: false,
        tags: c.refs ? c.refs.slice() : [],
        branches: [],
        subject: c.subject || '',
        time: c.time || 0,
        virtual: c.virtual
      }
      for (const ps of c.parents) {
        const ls = lanesExpectingSha(state, ps)
        const targetLane = ls.length ? ls[0] : lane
        const ei = state.edges.length
        state.edges.push({
          childIndex: i,
          parentSha: ps,
          laneFrom: lane,
          laneTo: targetLane,
          colorIdx: c.virtual === 'worktree' ? 0 : 2,
          isMergeEdge: false
        })
        ;(state.childEdges[i] || (state.childEdges[i] = [])).push(ei)
        let pel = state.parentEdges.get(ps)
        if (!pel) { pel = []; state.parentEdges.set(ps, pel) }
        pel.push(ei)
      }
      continue
    }

    state.bySha.set(c.sha, i)
    consumeHint(c.sha)

    // 找到所有期望此提交的泳道：第一条作为主泳道，其余在汇合处释放（O(1) 索引查找）
    const matching = lanesExpectingSha(state, c.sha)

    const hint = hints?.get(c.sha)
    let lane: number
    let colorIdx: number
    if (matching.length > 0) {
      // 已有泳道正在等待此提交时必须在 matching 中选择（hint 仅在 matching 内起 tie-break 作用），
      // 否则另开新泳道且不清除 matching 会导致线性链逐节点递增泳道（切分支后斜阶梯/连线打卷根因）
      lane = hint && matching.includes(hint.lane) ? hint.lane : matching[0]
      colorIdx = hint && lane === hint.lane ? hint.colorIdx : lanes[lane]!.colorIdx
      for (let m = 0; m < matching.length; m++) {
        if (matching[m] !== lane) setLaneSlot(state, matching[m], null)
      }
    } else if (hint && matching.length === 0) {
      // 占用保护：hint 指定泳道当前若已被其他期望提交占用，不盲目覆盖，改挑附近空闲泳道
      const curSlot = lanes[hint.lane]
      if (curSlot && curSlot.sha !== c.sha) {
        lane = pickFreeForNew(hint.lane)
        colorIdx = lane === state.mainLane ? 0 : hint.colorIdx
      } else {
        lane = hint.lane
        colorIdx = hint.colorIdx
      }
      setLaneSlot(state, lane, { sha: c.sha, colorIdx })
    } else {
      lane = pickFreeForNew(1)
      colorIdx = lane === state.mainLane ? 0 : pickLaneColor(state, lane, null, i)
      setLaneSlot(state, lane, { sha: c.sha, colorIdx })
    }

    if (lane > state.maxLane) state.maxLane = lane

    const meta = refsBySha.get(c.sha)
    const isHead = !!meta && meta.branches.length > 0

    const bx = isOrbit ? -i * state.colGap : lane * state.colGap
    const by = isOrbit ? lane * state.laneGap : i * state.laneGap

    const node: LayoutNode = {
      index: i,
      sha: c.sha,
      lane,
      colorIdx,
      bx,
      by,
      x: bx,
      y: by,
      isMerge: c.parents.length > 1,
      isHead,
      isMain: false,
      tags: meta?.tags.slice() ?? [],
      branches: meta?.branches.slice() ?? [],
      subject: c.subject || '',
      time: c.time || 0
    }
    state.nodes[i] = node

    const parents = c.parents
    if (parents.length === 0) {
      setLaneSlot(state, lane, null)
    } else {
      // 第一父沿当前泳道继续
      setLaneSlot(state, lane, { sha: parents[0], colorIdx })
      for (let p = 0; p < parents.length; p++) {
        const ps = parents[p]
        let targetLane = -1
        const ls = lanesExpectingSha(state, ps)
        if (ls.length) targetLane = ls[0]
        if (targetLane === -1 && p === 0) targetLane = lane
        else if (targetLane === -1) {
          targetLane = pickFreeLane(lanes, lane + p)
          const nextColor = pickLaneColor(state, targetLane, colorIdx, i)
          setLaneSlot(state, targetLane, { sha: ps, colorIdx: nextColor })
        }
        if (targetLane > state.maxLane) state.maxLane = targetLane
        const edgeColor = p === 0 ? colorIdx : (lanes[targetLane]?.colorIdx ?? colorIdx)
        const ei = state.edges.length
        state.edges.push({
          childIndex: i,
          parentSha: ps,
          laneFrom: lane,
          laneTo: targetLane,
          colorIdx: edgeColor,
          isMergeEdge: p > 0
        })
        ;(state.childEdges[i] || (state.childEdges[i] = [])).push(ei)
        let pel = state.parentEdges.get(ps)
        if (!pel) { pel = []; state.parentEdges.set(ps, pel) }
        pel.push(ei)
      }
    }
  }
  state.count += commits.length
}

const mainCache = new WeakMap<LayoutState, { sig: string; set: Set<string> }>()

/** 计算默认分支第一父链（仅对已加载提交）用于主线高亮 */
export function computeMainChain(
  state: LayoutState,
  commitsBySha: Map<string, CompactCommit>,
  defaultBranch: string,
  refs: RefInfo[]
): Set<string> {
  const def = refs.find(r => r.kind === 'branch' && r.name === defaultBranch) || refs.find(r => r.isHead)
  const set = new Set<string>()
  if (!def) return set
  const sig = `${def.sha}:${state.count}`
  const cached = mainCache.get(state)
  if (cached && cached.sig === sig) return cached.set
  for (let i = 0; i < state.count; i++) {
    const n = state.nodes[i]
    if (n) n.isMain = false
  }
  let cur: string | undefined = def.sha
  while (cur) {
    const ci = state.bySha.get(cur)
    if (ci === undefined) break
    const node = state.nodes[ci]
    set.add(cur)
    if (node) node.isMain = true
    cur = commitsBySha.get(cur)?.parents?.[0]
  }
  mainCache.set(state, { sig, set })
  return set
}

export function applyOffsets(
  state: LayoutState,
  offsets: Map<string, { dx: number; dy: number }>
): void {
  for (let i = 0; i < state.count; i++) {
    const n = state.nodes[i]
    if (!n) continue
    const off = offsets.get(n.sha)
    n.x = n.bx + (off ? off.dx : 0)
    n.y = n.by + (off ? off.dy : 0)
  }
}

export function edgeGeometry(
  child: { x: number; y: number },
  parent: { x: number; y: number } | undefined,
  orientation: Orientation,
  laneTo: number,
  laneGap: number,
  colGap: number
): [number, number, number, number, number, number, number, number] {
  const x1 = child.x, y1 = child.y
  if (parent) {
    // 三次贝塞尔控制点
    if (orientation === 'orbit') {
      const dx = parent.x - x1
      // bend 带符号（朝父节点方向），保证 |bend| <= 0.48|dx| 使两个控制点 x 严格单调，曲线不回头打卷
      const bend = Math.sign(dx || -1) * Math.min(Math.abs(dx) * 0.48, colGap * 0.9)
      return [x1, y1, x1 + bend, y1, parent.x - bend, parent.y, parent.x, parent.y]
    } else {
      const dy = parent.y - y1
      const bend = Math.min(Math.abs(dy) * 0.48, 96)
      return [x1, y1, x1, y1 + bend, parent.x, parent.y - bend, parent.x, parent.y]
    }
  }
  // 父提交尚未加载（后续分页）：画向目标泳道的短延伸虚线
  const laneY = orientation === 'orbit' ? laneTo * laneGap : y1
  const laneX = orientation === 'orbit' ? x1 : laneTo * colGap
  if (orientation === 'orbit') {
    const x2 = x1 - colGap * 0.65
    return [x1, y1, x1 - colGap * 0.3, y1, x2 + colGap * 0.15, laneY, x2, laneY]
  }
  const y2 = y1 + 34
  return [laneX, y1, laneX, y1 + 14, laneX, y2 - 14, laneX, y2]
}
