// M4-B 冲突行级归因：纯本地确定性行号区间重叠算法（零 LLM、零幻觉、纯函数可单测）。
// 输入两侧相对 merge-base 的 unified patch，先抽出每侧互不重叠的原文件编辑区间（EditGroup），
// 再按「原文件行号区间相交 / 纯插入点落在对方修改区内部」判定强重叠，按「边界紧邻」给出次级提示。

import { parseUnifiedHunks } from './diff.ts'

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
}

interface PairRelation {
  kind: 'overlap' | 'adjacent'
  segStart: number
  segEnd: number
}

function rangeText(s: number, e: number): string {
  return s === e ? `第 ${s} 行` : `第 ${s}–${e} 行`
}

/** 从一个 hunk 列表提取连续 ADD/DELETE 行块（遇到 CONTEXT 即切分，避免把不相邻的两处改动误并成一个区间） */
export function extractEditGroups(patch: string): SideEditGroup[] {
  const hunks = parseUnifiedHunks(patch)
  const groups: SideEditGroup[] = []

  for (let hi = 0; hi < hunks.length; hi++) {
    const h = hunks[hi]
    // cursorOld 始终指向下一条未消费的“原文件行号”，初始为 hunk.oldStart
    let cursorOld = Math.max(1, h.oldStart)
    let open = false
    let delCount = 0
    let addCount = 0
    let curInsertAfter = 0
    let curOldNumbers: number[] = []
    let curNewValues: number[] = []

    const flush = () => {
      if (!open) return
      const pureInsert = delCount === 0
      const baseStart = pureInsert
        ? curInsertAfter + 1
        : Math.min(...curOldNumbers)
      const baseEnd = pureInsert
        ? curInsertAfter
        : Math.max(...curOldNumbers)
      groups.push({
        index: groups.length,
        hunkIndex: hi,
        baseStart,
        baseEnd,
        pureInsert,
        insertAfter: pureInsert ? curInsertAfter : 0,
        addCount,
        delCount,
        newStart: curNewValues.length ? Math.min(...curNewValues) : null,
        newEnd: curNewValues.length ? Math.max(...curNewValues) : null
      })
      open = false
      delCount = 0
      addCount = 0
      curOldNumbers = []
      curNewValues = []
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
          curOldNumbers.push(ln.oldLine)
          cursorOld = ln.oldLine + 1
        } else {
          cursorOld++
        }
      } else {
        addCount++
        if (ln.newLine !== null) curNewValues.push(ln.newLine)
      }
    }
    flush()
  }

  return groups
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
      return { kind: 'overlap', segStart: p, segEnd: Math.max(p, Math.min(e, p)) }
    }
    // 恰好贴在修改区间左边界外侧（p = s-1，即在第 s 行之前）或右边界（p = e，在第 e 行之后）→ 紧邻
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

function approxMergedStart(
  baseStart: number,
  tGroups: SideEditGroup[],
  sGroups: SideEditGroup[]
): number {
  // 统计该位置之前的各侧净行数变化（近似偏移，供快速跳转参考）
  let delta = 0
  const addBefore = (g: SideEditGroup) => {
    const before = g.pureInsert ? g.insertAfter < baseStart : g.baseEnd < baseStart
    if (before) delta += g.addCount - g.delCount
  }
  for (const g of tGroups) addBefore(g)
  for (const g of sGroups) addBefore(g)
  return Math.max(1, baseStart + delta)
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

export function analyzeConflictOverlap(
  file: string,
  targetPatch: string,
  sourcePatch: string,
  opts?: { mergeBase?: string | null; targetLabel?: string; sourceLabel?: string }
): ConflictLineAnalysis {
  const mergeBase = opts?.mergeBase ?? null
  const targetLabel = opts?.targetLabel || '目标分支'
  const sourceLabel = opts?.sourceLabel || '源分支'
  const tHunks = parseUnifiedHunks(targetPatch)
  const sHunks = parseUnifiedHunks(sourcePatch)
  const tGroups = extractEditGroups(targetPatch)
  const sGroups = extractEditGroups(sourcePatch)

  interface PairEdge { t: number; s: number; rel: PairRelation }
  const overlapEdges: PairEdge[] = []
  const adjacentEdges: PairEdge[] = []

  for (let ti = 0; ti < tGroups.length; ti++) {
    for (let si = 0; si < sGroups.length; si++) {
      const rel = relateGroups(tGroups[ti], sGroups[si])
      if (!rel) continue
      if (rel.kind === 'overlap') overlapEdges.push({ t: ti, s: si, rel })
      else adjacentEdges.push({ t: ti, s: si, rel })
    }
  }

  // 用并查集把「共享同一侧编辑块或原行段相交」的强重叠对合并为连通簇，避免重复列出同一冲突段
  const parent = overlapEdges.map((_, i) => i)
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
  for (let i = 0; i < overlapEdges.length; i++) {
    for (let j = i + 1; j < overlapEdges.length; j++) {
      const ei = overlapEdges[i], ej = overlapEdges[j]
      const sameGroup = ei.t === ej.t || ei.s === ej.s
      const intervalOverlap = ei.rel.segStart <= ej.rel.segEnd && ej.rel.segStart <= ei.rel.segEnd
      if (sameGroup || intervalOverlap) union(i, j)
    }
  }

  const buckets = new Map<number, PairEdge[]>()
  overlapEdges.forEach((edge, i) => {
    const root = find(i)
    const arr = buckets.get(root)
    if (arr) arr.push(edge)
    else buckets.set(root, [edge])
  })

  const overlaps: OverlapItem[] = []
  for (const edges of buckets.values()) {
    const tIdx = Array.from(new Set(edges.map(e => e.t))).sort((a, b) => a - b)
    const sIdx = Array.from(new Set(edges.map(e => e.s))).sort((a, b) => a - b)
    const tg = tIdx.map(i => tGroups[i])
    const sg = sIdx.map(i => sGroups[i])
    const allG = [...tg, ...sg]
    const nonPure = allG.filter(g => !g.pureInsert)

    let baseStart = 0
    let baseEnd = 0
    let pureInsertPoint = false
    if (nonPure.length) {
      baseStart = Math.min(...nonPure.map(g => g.baseStart))
      baseEnd = Math.max(...nonPure.map(g => g.baseEnd))
    } else {
      pureInsertPoint = true
      baseStart = tg[0].insertAfter
      baseEnd = baseStart
    }

    const sum = (list: SideEditGroup[], k: 'addCount' | 'delCount') => list.reduce((acc, g) => acc + g[k], 0)
    const tAdd = sum(tg, 'addCount'), tDel = sum(tg, 'delCount')
    const sAdd = sum(sg, 'addCount'), sDel = sum(sg, 'delCount')
    const newRanges = (list: SideEditGroup[]): [number, number] | null => {
      const withNew = list.filter(g => g.newStart !== null && g.newEnd !== null)
      if (!withNew.length) return null
      return [Math.min(...withNew.map(g => g.newStart!)), Math.max(...withNew.map(g => g.newEnd!))]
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
      targetNewRange: newRanges(tg),
      sourceNewRange: newRanges(sg),
      approxMergedLine: approxMergedStart(baseStart, tGroups, sGroups),
      summary
    })
  }
  overlaps.sort((a, b) => a.baseStart - b.baseStart || a.baseEnd - b.baseEnd)

  // 紧邻提示：仅保留未直接参与任何强重叠对的边界相邻关系，最多列 50 条
  const overlapTSet = new Set(overlapEdges.map(e => e.t))
  const overlapSSet = new Set(overlapEdges.map(e => e.s))
  const adjacent: OverlapItem[] = []
  const sortedAdj = adjacentEdges.slice().sort((a, b) => a.rel.segStart - b.rel.segStart)
  for (const e of sortedAdj) {
    if (adjacent.length >= 50) break
    // 若两端都已经卷入强重叠簇，紧邻信息被重叠簇涵盖，不再重复刷屏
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
      summary: `紧邻提示（未直接重叠原行区间）：目标分支在原文件${rangeText(tg.baseStart, tg.pureInsert ? tg.baseStart : tg.baseEnd)}附近（+${tg.addCount}/-${tg.delCount}），源分支在${rangeText(sg.baseStart, sg.pureInsert ? sg.baseStart : sg.baseEnd)}附近（+${sg.addCount}/-${sg.delCount}）；Git 对相邻几行内的改动也可能报冲突。`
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
          // 纯插入没有删除行：在原文件插入点相邻行标一个淡色基准锚点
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
    headline = `定位到 ${overlapCount} 处行区间重叠（两侧改了同一段原文件代码）。下方两栏已高亮对应改动行，逐条说明见上方。`
  } else if (adjacentCount > 0) {
    verdict = 'only-adjacent'
    headline = `两侧行区间未直接相交，但发现 ${adjacentCount} 处紧邻改动；Git 对相隔很近（默认 3 行上下文内）的修改也可能判为冲突，请对照下方两栏。`
  } else {
    verdict = 'no-overlap'
    headline = `两侧相对共同祖先的行区间未直接重叠（可能是相邻上下文合并冲突或二进制/重命名类冲突）。下方展示两边各自相对共同祖先的全部改动供对照。`
  }

  return {
    file,
    mergeBase,
    targetLabel,
    sourceLabel,
    targetAdds: tGroups.reduce((a, g) => a + g.addCount, 0),
    targetDels: tGroups.reduce((a, g) => a + g.delCount, 0),
    sourceAdds: sGroups.reduce((a, g) => a + g.addCount, 0),
    sourceDels: sGroups.reduce((a, g) => a + g.delCount, 0),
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
    headline
  }
}
