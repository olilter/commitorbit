// M4-B 冲突行级归因：纯本地确定性行号区间重叠算法（零 LLM、零幻觉、纯函数可单测）。
// 输入两侧相对 merge-base 的 unified patch，先抽出每侧互不重叠的原文件编辑区间（EditGroup），
// 再按「原文件行号区间相交 / 纯插入点落在对方修改区内部」判定强重叠，按「边界紧邻」给出次级提示。
// 性能设计：标量 min/max（不展开大数组）、区间包络扫描线筛选候选对（避免 O(G²) 全笛卡尔积）、
// O(E log E) 并查集连通簇合并、前缀和二分估算偏移；并内置输入规模与工作预算护栏。

import { parseUnifiedHunks, type DiffHunk } from './diff.ts'

export interface SideEditGroup {
  index: number
  hunkIndex: number
  /** 非纯插入：被删/改的原文件闭区间起点；纯插入：insertAfter + 1 */
  baseStart: number
  /** 非纯插入：被删/改的原文件闭区间终点；纯插入：insertAfter（空区间） */
  baseEnd: number
  pureInsert: boolean
  /** 纯插入位置：插入内容位于原文件该行之后（0 表示文件最开头） */
  insertAfter: number
  addCount: number
  delCount: number
  /** 对应新文件行号范围（纯删除无新增行时为 null） */
  newStart: number | null
  newEnd: number | null
}

export interface OverlapItem {
  kind: 'overlap' | 'adjacent'
  /** 在原文件上的区间起点（纯插入点冲突时等于 insertAfter） */
  baseStart: number
  /** 在原文件上的区间终点（闭区间） */
  baseEnd: number
  pureInsertPoint: boolean
  /** 涉及的本侧/对侧 EditGroup 下标（已去重排序） */
  targetGroups: number[]
  sourceGroups: number[]
  targetAdd: number
  targetDel: number
  sourceAdd: number
  sourceDel: number
  targetNewRange: [number, number] | null
  sourceNewRange: [number, number] | null
  /** 由两侧非重叠前置改动累计偏移近似推算的合并后行位置（仅供参考） */
  approxMergedLine: number | null
  summary: string
}

export interface LineRangeHighlight {
  oldRanges: [number, number][]
  newRanges: [number, number][]
}

export interface ConflictLineAnalysis {
  file: string
  mergeBase: string | null
  targetLabel: string
  sourceLabel: string
  targetAdds: number
  targetDels: number
  sourceAdds: number
  sourceDels: number
  hunksTargetCount: number
  hunksSourceCount: number
  targetEditGroupCount: number
  sourceEditGroupCount: number
  /** 强重叠区间数 */
  overlapCount: number
  adjacentCount: number
  overlaps: OverlapItem[]
  adjacent: OverlapItem[]
  targetHighlight: LineRangeHighlight
  sourceHighlight: LineRangeHighlight
  verdict: 'conflict-overlap' | 'only-adjacent' | 'no-overlap' | 'no-edits'
  headline: string
  /** 补丁过大或计算预算超限时为 true：已自动降级，仅展示原始两侧 Diff 供人工对照 */
  degraded?: boolean
}

interface PairRelation {
  kind: 'overlap' | 'adjacent'
  segStart: number
  segEnd: number
}

/** 输入规模护栏（可被 opts 覆盖，主要用于测试） */
export interface ConflictAnalyzeLimits {
  maxTotalDiffLines?: number
  maxEditGroups?: number
  maxWorkSteps?: number
  maxOverlapItems?: number
}

const DEFAULT_LIMITS: Required<ConflictAnalyzeLimits> = {
  // 两侧合计最多 25 万变更行、8 万个编辑块；远超普通源码冲突（几行~几百行）
  maxTotalDiffLines: 250_000,
  maxEditGroups: 80_000,
  // 包络筛选与扫描的工作步数硬上限（约 150 万次简单整数比较，数十毫秒内必返回）
  maxWorkSteps: 1_500_000,
  // UI 最多一次性渲染 400 个重叠卡片，避免结果本身撑爆 DOM
  maxOverlapItems: 400
}

function rangeText(s: number, e: number): string {
  return s === e ? `第 ${s} 行` : `第 ${s}–${e} 行`
}

function extractGroupsFromHunks(hunks: DiffHunk[]): SideEditGroup[] {
  const groups: SideEditGroup[] = []

  for (let hi = 0; hi < hunks.length; hi++) {
    const h = hunks[hi]
    // cursorOld 始终指向下一条未消费的“原文件行号”，初始为 hunk.oldStart
    let cursorOld = Math.max(1, h.oldStart)
    let open = false
    let delCount = 0
    let addCount = 0
    let curInsertAfter = 0
    // 标量维护 min/max，绝不创建大数组或用 Math.min(...arr)（避免几十万参数触发 RangeError 栈溢出）
    let minOld = Infinity
    let maxOld = -Infinity
    let minNew = Infinity
    let maxNew = -Infinity
    let hasNew = false

    const flush = () => {
      if (!open) return
      const pureInsert = delCount === 0
      const baseStart = pureInsert ? curInsertAfter + 1 : minOld
      const baseEnd = pureInsert ? curInsertAfter : maxOld
      groups.push({
        index: groups.length,
        hunkIndex: hi,
        baseStart,
        baseEnd,
        pureInsert,
        insertAfter: pureInsert ? curInsertAfter : 0,
        addCount,
        delCount,
        newStart: hasNew ? minNew : null,
        newEnd: hasNew ? maxNew : null
      })
      open = false
      delCount = 0
      addCount = 0
      minOld = Infinity
      maxOld = -Infinity
      minNew = Infinity
      maxNew = -Infinity
      hasNew = false
    }

    for (const ln of h.lines) {
      if (ln.type === 'CONTEXT') {
        flush()
        if (ln.oldLine !== null) cursorOld = ln.oldLine + 1
        continue
      }
      if (ln.type !== 'ADD' && ln.type !== 'DELETE') continue

      if (!open) {
        open = true
        curInsertAfter = Math.max(0, cursorOld - 1)
      }
      if (ln.type === 'DELETE') {
        delCount++
        if (ln.oldLine !== null) {
          if (ln.oldLine < minOld) minOld = ln.oldLine
          if (ln.oldLine > maxOld) maxOld = ln.oldLine
          cursorOld = ln.oldLine + 1
        } else {
          if (cursorOld < minOld) minOld = cursorOld
          if (cursorOld > maxOld) maxOld = cursorOld
          cursorOld++
        }
      } else {
        addCount++
        if (ln.newLine !== null) {
          hasNew = true
          if (ln.newLine < minNew) minNew = ln.newLine
          if (ln.newLine > maxNew) maxNew = ln.newLine
        }
      }
    }
    flush()
  }

  return groups
}

/** 从一个 hunk 列表提取连续 ADD/DELETE 行块（遇到 CONTEXT 即切分，避免把不相邻的两处改动误并成一个区间） */
export function extractEditGroups(patch: string): SideEditGroup[] {
  return extractGroupsFromHunks(parseUnifiedHunks(patch))
}

function relateGroups(a: SideEditGroup, b: SideEditGroup): PairRelation | null {
  if (a.pureInsert && b.pureInsert) {
    if (a.insertAfter === b.insertAfter) {
      return { kind: 'overlap', segStart: a.insertAfter, segEnd: a.insertAfter }
    }
    return null
  }

  // 一侧纯插入、另一侧非纯插入（修改/删除区间 [s, e]）
  if (a.pureInsert || b.pureInsert) {
    const ins = a.pureInsert ? a : b
    const rng = a.pureInsert ? b : a
    const p = ins.insertAfter
    const s = rng.baseStart
    const e = rng.baseEnd
    // 插入点位于 [s, e) 内（即在 s 与 s+1 之间，或严格内部）→ 落在对方修改/删除区内部
    if (p >= s && p < e) {
      return { kind: 'overlap', segStart: p, segEnd: p }
    }
    // 恰好贴在修改区间左边界外侧（p = s-1）或右边界（p = e）→ 紧邻
    if (p === s - 1 || p === e) {
      return { kind: 'adjacent', segStart: Math.min(p, s), segEnd: Math.max(p, e) }
    }
    return null
  }

  const s1 = a.baseStart, e1 = a.baseEnd
  const s2 = b.baseStart, e2 = b.baseEnd
  if (s1 <= e2 && s2 <= e1) {
    return { kind: 'overlap', segStart: Math.max(s1, s2), segEnd: Math.min(e1, e2) }
  }
  if (e1 + 1 === s2 || e2 + 1 === s1) {
    return { kind: 'adjacent', segStart: Math.min(s1, s2), segEnd: Math.max(e1, e2) }
  }
  return null
}

/**
 * 包络区间 I(g) = [lo, hi]，保证 relateGroups(a, b) != null ⇒ I(a) 与 I(b) 相交（超集上界，零漏报）。
 * - 非纯插入：[baseStart - 1, baseEnd + 1]
 * - 纯插入：[insertAfter, insertAfter]（相邻为 p = s-1 时 I(b)=[s-1,...] 恰好含 p；相邻 p = e 时含 p）
 */
function envelopeOf(g: SideEditGroup): [number, number] {
  if (g.pureInsert) return [g.insertAfter, g.insertAfter]
  return [g.baseStart - 1, g.baseEnd + 1]
}

/** 预计算净增删偏移前缀和，O(log N) 查询 baseStart 之前的累计偏移（替代逐簇 O(N) 扫描） */
function buildOffsetIndex(groups: SideEditGroup[]): { pos: number[]; prefix: number[] } {
  const items: { pos: number; delta: number }[] = []
  for (const g of groups) {
    const pos = g.pureInsert ? g.insertAfter : g.baseEnd
    items.push({ pos, delta: g.addCount - g.delCount })
  }
  items.sort((a, b) => a.pos - b.pos)
  const pos = new Array<number>(items.length)
  const prefix = new Array<number>(items.length + 1)
  prefix[0] = 0
  for (let i = 0; i < items.length; i++) {
    pos[i] = items[i].pos
    prefix[i + 1] = prefix[i] + items[i].delta
  }
  return { pos, prefix }
}

function mergeRanges(ranges: [number, number][]): [number, number][] {
  if (!ranges.length) return []
  const sorted = ranges.slice().sort((x, y) => x[0] - y[0] || x[1] - y[1])
  const out: [number, number][] = [[sorted[0][0], sorted[0][1]]]
  for (let i = 1; i < sorted.length; i++) {
    const last = out[out.length - 1]
    const cur = sorted[i]
    if (cur[0] <= last[1] + 1) {
      last[1] = Math.max(last[1], cur[1])
    } else {
      out.push([cur[0], cur[1]])
    }
  }
  return out
}

function makeDegradedAnalysis(
  file: string,
  mergeBase: string | null,
  targetLabel: string,
  sourceLabel: string,
  tHunksCount: number,
  sHunksCount: number,
  tGroups: SideEditGroup[],
  sGroups: SideEditGroup[],
  reason: string
): ConflictLineAnalysis {
  const sumK = (list: SideEditGroup[], k: 'addCount' | 'delCount') => {
    let s = 0
    for (const g of list) s += g[k]
    return s
  }
  return {
    file,
    mergeBase,
    targetLabel,
    sourceLabel,
    targetAdds: sumK(tGroups, 'addCount'),
    targetDels: sumK(tGroups, 'delCount'),
    sourceAdds: sumK(sGroups, 'addCount'),
    sourceDels: sumK(sGroups, 'delCount'),
    hunksTargetCount: tHunksCount,
    hunksSourceCount: sHunksCount,
    targetEditGroupCount: tGroups.length,
    sourceEditGroupCount: sGroups.length,
    overlapCount: 0,
    adjacentCount: 0,
    overlaps: [],
    adjacent: [],
    targetHighlight: { oldRanges: [], newRanges: [] },
    sourceHighlight: { oldRanges: [], newRanges: [] },
    verdict: 'no-overlap',
    headline: reason,
    degraded: true
  }
}

/** 供 Worker 超时等外部降级场景构造同构降级结果（主线程只需展示原始两侧 Diff） */
export function createDegradedConflictAnalysis(
  file: string,
  mergeBase: string | null,
  targetLabel: string,
  sourceLabel: string,
  reason: string
): ConflictLineAnalysis {
  return makeDegradedAnalysis(file, mergeBase, targetLabel, sourceLabel, 0, 0, [], [], reason)
}

export function analyzeConflictOverlap(
  file: string,
  targetPatch: string,
  sourcePatch: string,
  opts?: {
    mergeBase?: string | null
    targetLabel?: string
    sourceLabel?: string
    limits?: ConflictAnalyzeLimits
  }
): ConflictLineAnalysis {
  const mergeBase = opts?.mergeBase ?? null
  const targetLabel = opts?.targetLabel || '目标分支'
  const sourceLabel = opts?.sourceLabel || '源分支'
  const limits: Required<ConflictAnalyzeLimits> = { ...DEFAULT_LIMITS, ...(opts?.limits || {}) }

  // 先做零解析开销的字节护栏，再解析 hunk
  const MAX_PATCH_CHARS = 4 * 1024 * 1024
  const tHunks = parseUnifiedHunks(targetPatch)
  const sHunks = parseUnifiedHunks(sourcePatch)
  let tDiffLines = 0
  let sDiffLines = 0
  for (const h of tHunks) tDiffLines += h.lines.length
  for (const h of sHunks) sDiffLines += h.lines.length

  const tGroups = extractGroupsFromHunks(tHunks)
  const sGroups = extractGroupsFromHunks(sHunks)

  const sumK = (list: SideEditGroup[], k: 'addCount' | 'delCount') => {
    let s = 0
    for (const g of list) s += g[k]
    return s
  }

  if (
    targetPatch.length + sourcePatch.length > MAX_PATCH_CHARS ||
    tDiffLines + sDiffLines > limits.maxTotalDiffLines ||
    tGroups.length + sGroups.length > limits.maxEditGroups
  ) {
    return makeDegradedAnalysis(
      file, mergeBase, targetLabel, sourceLabel,
      tHunks.length, sHunks.length, tGroups, sGroups,
      `补丁规模过大（两侧共约 ${Math.round((tDiffLines + sDiffLines) / 1000)} 千行、${tGroups.length + sGroups.length} 个编辑块），为保证界面流畅已自动跳过行级重叠自动归因。下方仍展示原始两侧 Diff（正文受行预算保护），是否冲突请以合并预检结果为准。`
    )
  }

  interface PairEdge { t: number; s: number; rel: PairRelation }
  const overlapEdges: PairEdge[] = []
  const adjacentEdges: PairEdge[] = []

  // 1) 包络扫描线候选对枚举：s 按包络左端点排序，t 也按包络左端点升序处理，
  //    维护包络右端点 >= 当前 L_t 的活动 s 列表，仅对包络相交的候选调用精确 relateGroups。
  //    带工作步数硬预算，超密区间组合也会在限定步数内安全降级，不会秒级卡死主线程。
  const sOrder = sGroups.map((_, i) => i).sort((a, b) => {
    const ea = envelopeOf(sGroups[a]), eb = envelopeOf(sGroups[b])
    return ea[0] - eb[0] || ea[1] - eb[1] || a - b
  })
  const sEnv: [number, number][] = sGroups.map(envelopeOf)
  const tEnv: [number, number][] = tGroups.map(envelopeOf)
  const tOrder = tGroups.map((_, i) => i).sort((a, b) => tEnv[a][0] - tEnv[b][0] || tEnv[a][1] - tEnv[b][1] || a - b)

  const activeS: number[] = []
  let sPtr = 0
  let workSteps = 0
  let budgetExceeded = false

  for (const ti of tOrder) {
    const [tLo, tHi] = tEnv[ti]
    while (sPtr < sOrder.length && sEnv[sOrder[sPtr]][0] <= tHi) {
      if (++workSteps > limits.maxWorkSteps) { budgetExceeded = true; break }
      activeS.push(sOrder[sPtr++])
    }
    if (budgetExceeded) break

    // 原地压实活动列表：剔除右端点 < tLo 的过期区间（每次扫描计数纳入预算）
    let w = 0
    for (let r = 0; r < activeS.length; r++) {
      if (++workSteps > limits.maxWorkSteps) { budgetExceeded = true; break }
      const si = activeS[r]
      if (sEnv[si][1] >= tLo) activeS[w++] = si
    }
    if (budgetExceeded) break
    activeS.length = w

    // 仅枚举包络相交的候选对（精确 relateGroups 再过滤包络带来的 1 行余量）
    for (let k = 0; k < activeS.length; k++) {
      if (++workSteps > limits.maxWorkSteps) { budgetExceeded = true; break }
      const si = activeS[k]
      const rel = relateGroups(tGroups[ti], sGroups[si])
      if (!rel) continue
      if (rel.kind === 'overlap') overlapEdges.push({ t: ti, s: si, rel })
      else adjacentEdges.push({ t: ti, s: si, rel })
    }
    if (budgetExceeded) break
  }

  // 保持输出顺序与原 t/s 下标顺序一致（确定性）
  overlapEdges.sort((a, b) => a.t - b.t || a.s - b.s)
  adjacentEdges.sort((a, b) => a.t - b.t || a.s - b.s)

  if (budgetExceeded) {
    return makeDegradedAnalysis(
      file, mergeBase, targetLabel, sourceLabel,
      tHunks.length, sHunks.length, tGroups, sGroups,
      `改动区间高度交错密集，行级重叠分析超出单次安全计算预算已自动降级。下方仍展示原始两侧 Diff 供对照；是否冲突请以合并预检 git merge-tree 结果为准。`
    )
  }

  // 2) 标准并查集（路径压缩 + 按根合并）：
  //    原 O(E²) 两两比较改为三个 O(E log E) 维度合并，连通关系完全等价：
  //    a) 共享同一 t 组；b) 共享同一 s 组；c) 区间段 [segStart, segEnd] 相交连通（排序扫描最大值代表元）
  const E = overlapEdges.length
  const parent = new Int32Array(E)
  for (let i = 0; i < E; i++) parent[i] = i
  const find = (x: number): number => {
    let r = x
    while (parent[r] !== r) r = parent[r]
    let cur = x
    while (parent[cur] !== cur) {
      const next = parent[cur]
      parent[cur] = r
      cur = next
    }
    return r
  }
  const union = (a: number, b: number) => {
    const ra = find(a), rb = find(b)
    if (ra !== rb) parent[rb] = ra
  }

  const firstByT = new Map<number, number>()
  const firstByS = new Map<number, number>()
  for (let i = 0; i < E; i++) {
    const e = overlapEdges[i]
    const ft = firstByT.get(e.t)
    if (ft === undefined) firstByT.set(e.t, i)
    else union(i, ft)
    const fs = firstByS.get(e.s)
    if (fs === undefined) firstByS.set(e.s, i)
    else union(i, fs)
  }

  const bySeg = Array.from({ length: E }, (_, i) => i).sort(
    (a, b) => overlapEdges[a].rel.segStart - overlapEdges[b].rel.segStart || overlapEdges[a].rel.segEnd - overlapEdges[b].rel.segEnd
  )
  let maxSegEnd = -Infinity
  let maxSegEdgeIdx = -1
  for (const idx of bySeg) {
    const seg = overlapEdges[idx].rel
    if (seg.segStart <= maxSegEnd && maxSegEdgeIdx >= 0) {
      union(idx, maxSegEdgeIdx)
      if (seg.segEnd > maxSegEnd) {
        maxSegEnd = seg.segEnd
        maxSegEdgeIdx = idx
      }
    } else {
      maxSegEnd = seg.segEnd
      maxSegEdgeIdx = idx
    }
  }

  const buckets = new Map<number, PairEdge[]>()
  overlapEdges.forEach((edge, i) => {
    const root = find(i)
    const arr = buckets.get(root)
    if (arr) arr.push(edge)
    else buckets.set(root, [edge])
  })

  const tOffIdx = buildOffsetIndex(tGroups)
  const sOffIdx = buildOffsetIndex(sGroups)
  const sumBefore = (idx: { pos: number[]; prefix: number[] }, limit: number): number => {
    let lo = 0, hi = idx.pos.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (idx.pos[mid] < limit) lo = mid + 1
      else hi = mid
    }
    return idx.prefix[lo]
  }
  const approxMergedAt = (baseStart: number): number =>
    Math.max(1, baseStart + sumBefore(tOffIdx, baseStart) + sumBefore(sOffIdx, baseStart))

  const overlaps: OverlapItem[] = []
  let overlapsClipped = false
  for (const edges of buckets.values()) {
    if (overlaps.length >= limits.maxOverlapItems) {
      overlapsClipped = true
      break
    }
    const tSet = new Set<number>()
    const sSet = new Set<number>()
    for (const e of edges) { tSet.add(e.t); sSet.add(e.s) }
    const tIdx = Array.from(tSet).sort((a, b) => a - b)
    const sIdx = Array.from(sSet).sort((a, b) => a - b)
    const tg = tIdx.map(i => tGroups[i])
    const sg = sIdx.map(i => sGroups[i])

    let baseStart = 0
    let baseEnd = 0
    let pureInsertPoint = false
    let nonPureCount = 0
    let minNonPureStart = Infinity
    let maxNonPureEnd = -Infinity
    let minTNew = Infinity, maxTNew = -Infinity, hasTNew = false
    let minSNew = Infinity, maxSNew = -Infinity, hasSNew = false
    let tAdd = 0, tDel = 0, sAdd = 0, sDel = 0
    for (const g of tg) {
      if (!g.pureInsert) {
        nonPureCount++
        if (g.baseStart < minNonPureStart) minNonPureStart = g.baseStart
        if (g.baseEnd > maxNonPureEnd) maxNonPureEnd = g.baseEnd
      }
      if (g.newStart !== null && g.newEnd !== null) {
        hasTNew = true
        if (g.newStart < minTNew) minTNew = g.newStart
        if (g.newEnd > maxTNew) maxTNew = g.newEnd
      }
      tAdd += g.addCount; tDel += g.delCount
    }
    for (const g of sg) {
      if (!g.pureInsert) {
        nonPureCount++
        if (g.baseStart < minNonPureStart) minNonPureStart = g.baseStart
        if (g.baseEnd > maxNonPureEnd) maxNonPureEnd = g.baseEnd
      }
      if (g.newStart !== null && g.newEnd !== null) {
        hasSNew = true
        if (g.newStart < minSNew) minSNew = g.newStart
        if (g.newEnd > maxSNew) maxSNew = g.newEnd
      }
      sAdd += g.addCount; sDel += g.delCount
    }

    if (nonPureCount > 0) {
      baseStart = minNonPureStart
      baseEnd = maxNonPureEnd
    } else {
      pureInsertPoint = true
      baseStart = tg[0].insertAfter
      baseEnd = baseStart
    }

    let summary: string
    if (pureInsertPoint) {
      summary = baseStart === 0
        ? `两侧都在原文件开头插入新代码：目标分支插入 +${tAdd} 行，源分支插入 +${sAdd} 行（插入位置相同）。`
        : `两侧都在原文件第 ${baseStart} 行之后同一位置插入新代码：目标分支插入 +${tAdd} 行，源分支插入 +${sAdd} 行。`
    } else {
      let note = ''
      if (tDel > 0 && sDel === 0) note = '（目标分支删除/改写了这些原行，源分支在同一位置插入了新行）'
      else if (sDel > 0 && tDel === 0) note = '（源分支删除/改写了这些原行，目标分支在同一位置插入了新行）'
      else note = '（两侧修改或删除了重叠的原行区间）'
      summary = `两侧都修改了原文件${rangeText(baseStart, baseEnd)}：目标分支改了 +${tAdd}/-${tDel} 行，源分支改了 +${sAdd}/-${sDel} 行${note}。`
    }

    overlaps.push({
      kind: 'overlap',
      baseStart,
      baseEnd,
      pureInsertPoint,
      targetGroups: tIdx,
      sourceGroups: sIdx,
      targetAdd: tAdd,
      targetDel: tDel,
      sourceAdd: sAdd,
      sourceDel: sDel,
      targetNewRange: hasTNew ? [minTNew, maxTNew] : null,
      sourceNewRange: hasSNew ? [minSNew, maxSNew] : null,
      approxMergedLine: approxMergedAt(baseStart),
      summary
    })
  }
  overlaps.sort((a, b) => a.baseStart - b.baseStart || a.baseEnd - b.baseEnd)

  // 紧邻提示：仅保留未直接参与任何强重叠对的边界相邻关系，最多列 50 条
  const overlapTSet = new Set<number>()
  const overlapSSet = new Set<number>()
  for (const e of overlapEdges) { overlapTSet.add(e.t); overlapSSet.add(e.s) }
  const adjacent: OverlapItem[] = []
  for (const e of adjacentEdges) {
    if (adjacent.length >= 50) break
    if (overlapTSet.has(e.t) && overlapSSet.has(e.s)) continue
    const tg = tGroups[e.t], sg = sGroups[e.s]
    const baseStart = Math.min(tg.baseStart, sg.baseStart)
    const baseEnd = Math.max(tg.pureInsert ? tg.insertAfter : tg.baseEnd, sg.pureInsert ? sg.insertAfter : sg.baseEnd)
    adjacent.push({
      kind: 'adjacent',
      baseStart,
      baseEnd,
      pureInsertPoint: false,
      targetGroups: [e.t],
      sourceGroups: [e.s],
      targetAdd: tg.addCount,
      targetDel: tg.delCount,
      sourceAdd: sg.addCount,
      sourceDel: sg.delCount,
      targetNewRange: tg.newStart !== null ? [tg.newStart, tg.newEnd!] : null,
      sourceNewRange: sg.newStart !== null ? [sg.newStart, sg.newEnd!] : null,
      approxMergedLine: null,
      summary: `紧邻提示（未直接重叠原行区间）：目标分支在原文件${rangeText(tg.baseStart, tg.pureInsert ? tg.baseStart : tg.baseEnd)}附近（+${tg.addCount}/-${tg.delCount}），源分支在${rangeText(sg.baseStart, sg.pureInsert ? sg.baseStart : sg.baseEnd)}附近（+${sg.addCount}/-${sg.delCount}）；未检出直接行重叠，但处于冲突上下文邻近区，Git 对默认 3 行上下文内的改动也可能报冲突（是否冲突仍以合并预检为准）。`
    })
  }

  const highlightOf = (isTarget: boolean): LineRangeHighlight => {
    const oldR: [number, number][] = []
    const newR: [number, number][] = []
    for (const ov of overlaps) {
      const groups = (isTarget ? ov.targetGroups : ov.sourceGroups).map(i => (isTarget ? tGroups : sGroups)[i])
      for (const g of groups) {
        if (g.delCount > 0) oldR.push([g.baseStart, g.baseEnd])
        else {
          const anchor = g.insertAfter === 0 ? 1 : g.insertAfter
          oldR.push([anchor, anchor])
        }
        if (g.newStart !== null && g.newEnd !== null) newR.push([g.newStart, g.newEnd])
      }
    }
    return { oldRanges: mergeRanges(oldR), newRanges: mergeRanges(newR) }
  }

  const overlapCount = overlaps.length
  const adjacentCount = adjacent.length
  let verdict: ConflictLineAnalysis['verdict']
  let headline: string
  if (tGroups.length === 0 && sGroups.length === 0) {
    verdict = 'no-edits'
    headline = '两侧相对共同祖先都没有文本行改动（可能是二进制冲突、文件模式变更或目录/重命名类冲突），无法做文本行区间归因。'
  } else if (overlapCount > 0) {
    verdict = 'conflict-overlap'
    headline = `定位到 ${overlapCount}${overlapsClipped ? '+' : ''} 处行区间重叠（两侧改了同一段原文件代码）。下方两栏已高亮对应改动行，逐条说明见上方。`
  } else if (adjacentCount > 0) {
    verdict = 'only-adjacent'
    headline = `未检出直接行重叠，但发现 ${adjacentCount} 处改动处于冲突上下文邻近区（相邻几行内的改动 Git 也可能判冲突）。是否冲突仍以合并预检 git merge-tree 结果为准，请对照下方两栏。`
  } else {
    verdict = 'no-overlap'
    headline = `两侧相对共同祖先的行区间未直接重叠（可能是相邻上下文合并冲突或二进制/重命名类冲突）。是否冲突仍以合并预检结果为准；下方展示两边各自相对共同祖先的全部改动供对照。`
  }

  return {
    file,
    mergeBase,
    targetLabel,
    sourceLabel,
    targetAdds: sumK(tGroups, 'addCount'),
    targetDels: sumK(tGroups, 'delCount'),
    sourceAdds: sumK(sGroups, 'addCount'),
    sourceDels: sumK(sGroups, 'delCount'),
    hunksTargetCount: tHunks.length,
    hunksSourceCount: sHunks.length,
    targetEditGroupCount: tGroups.length,
    sourceEditGroupCount: sGroups.length,
    overlapCount,
    adjacentCount,
    overlaps,
    adjacent,
    targetHighlight: highlightOf(true),
    sourceHighlight: highlightOf(false),
    verdict,
    headline,
    ...(overlapsClipped ? { headline: headline + `（仅展示前 ${limits.maxOverlapItems} 条重叠详情，完整冲突文件与状态请以合并预检为准。）` } : {})
  }
}
