import type { CompactCommit, RefInfo } from './types'

export type Orientation = 'orbit' | 'compact'

export const PALETTE = [
  '#2bb8a8', // 孔雀青（主线）
  '#6b8fd6', '#c49a5f', '#7aa874', '#b9798c',
  '#9386c4', '#6a9eab', '#bf7f65', '#98a86a', '#5fa6c2',
  '#d97762', '#8fa3ff', '#c9b458', '#5bc48a'
]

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
      colorIdx = lane === state.mainLane ? 0 : state.colorSeq++ % PALETTE.length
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
          const nextColor = colorIdx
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
