import type { CompactCommit, StashInfo, WorktreeOverview } from './types'
import type { LayoutState } from './layout'

export const WORKTREE_SHA = 'UNCOMMITTED'
export const MAX_STASH_NODES = 20

export function isVirtualSha(sha: string): boolean {
  return sha === WORKTREE_SHA || sha.startsWith('STASH-')
}

/** 合成工作区与 Stash 虚拟提交（顺序：工作区在前，Stash 其次，均在真实提交之前以保证子先父后） */
export function buildVirtualCommits(
  worktree: WorktreeOverview | null,
  stashes: StashInfo[],
  headSha: string | null,
  nowSec = Math.floor(Date.now() / 1000)
): CompactCommit[] {
  const out: CompactCommit[] = []
  if (worktree && worktree.hasChanges) {
    out.push({
      sha: WORKTREE_SHA,
      parents: headSha ? [headSha] : [],
      author: '',
      time: nowSec,
      subject: `未提交改动（已暂存 ${worktree.staged} · 未暂存 ${worktree.unstaged} · 未跟踪 ${worktree.untracked}${worktree.truncated ? ' · 已截断' : ''}）`,
      refs: ['工作区'],
      virtual: 'worktree'
    })
  }
  for (const s of stashes.slice(0, MAX_STASH_NODES)) {
    out.push({
      sha: s.virtualSha,
      parents: s.baseSha ? [s.baseSha] : (headSha ? [headSha] : []),
      author: '',
      time: s.time || nowSec,
      subject: s.message,
      refs: [s.selector],
      virtual: 'stash'
    })
  }
  return out
}

export function composeDisplayCommits(
  realCommits: CompactCommit[],
  worktree: WorktreeOverview | null,
  stashes: StashInfo[],
  headSha: string | null
): CompactCommit[] {
  return [...buildVirtualCommits(worktree, stashes, headSha), ...realCommits]
}

/** 提取当前已排布节点的泳道/颜色，供前插刷新重建时保持旧节点泳道与颜色不变 */
export function buildLaneHints(layout: LayoutState | null): Map<string, { lane: number; colorIdx: number }> {
  const map = new Map<string, { lane: number; colorIdx: number }>()
  if (!layout) return map
  for (let i = 0; i < layout.count; i++) {
    const n = layout.nodes[i]
    if (!n || n.virtual) continue
    map.set(n.sha, { lane: n.lane, colorIdx: n.colorIdx })
  }
  return map
}

/**
 * 稳定拓扑排序（子先父后，保证已加载父下标 > 子下标）：
 * 以输入数组下标为优先级做 Kahn 最小堆排序，最大程度保持原有相对顺序（仅把乱序新提交移到其父节点之前）。
 */
export function orderCommitsTopologically(commits: CompactCommit[]): CompactCommit[] {
  const uniq: CompactCommit[] = []
  const shaToIdx = new Map<string, number>()
  for (const c of commits) {
    if (!shaToIdx.has(c.sha)) {
      shaToIdx.set(c.sha, uniq.length)
      uniq.push(c)
    }
  }
  const n = uniq.length
  if (n <= 1) return uniq

  const inDeg = new Int32Array(n)
  const parentIdxs: number[][] = new Array(n)
  for (let i = 0; i < n; i++) {
    const pIdxs: number[] = []
    const seenP = new Set<number>()
    for (const p of uniq[i].parents) {
      const pi = shaToIdx.get(p)
      if (pi !== undefined && pi !== i && !seenP.has(pi)) {
        seenP.add(pi)
        pIdxs.push(pi)
        inDeg[pi]++ // inDeg[父] = 集合内子节点数；子节点出队后才允许父节点出队
      }
    }
    parentIdxs[i] = pIdxs
  }

  // 节点下标本身即输入顺序 rank，直接用数值最小堆保持稳定性
  const heap: number[] = []
  const heapPush = (v: number) => {
    heap.push(v)
    let i = heap.length - 1
    while (i > 0) {
      const p = (i - 1) >> 1
      if (heap[p] <= heap[i]) break
      const tmp = heap[p]; heap[p] = heap[i]; heap[i] = tmp
      i = p
    }
  }
  const heapPop = (): number => {
    const top = heap[0]
    const last = heap.pop()!
    if (heap.length > 0) {
      heap[0] = last
      let i = 0
      for (;;) {
        const l = i * 2 + 1
        const r = l + 1
        let m = i
        if (l < heap.length && heap[l] < heap[m]) m = l
        if (r < heap.length && heap[r] < heap[m]) m = r
        if (m === i) break
        const tmp = heap[m]; heap[m] = heap[i]; heap[i] = tmp
        i = m
      }
    }
    return top
  }

  for (let i = 0; i < n; i++) if (inDeg[i] === 0) heapPush(i)
  const out: CompactCommit[] = []
  const emitted = new Uint8Array(n)
  while (heap.length > 0) {
    const u = heapPop()
    emitted[u] = 1
    out.push(uniq[u])
    for (const pi of parentIdxs[u]) {
      inDeg[pi]--
      if (inDeg[pi] === 0) heapPush(pi)
    }
  }
  if (out.length < n) {
    // 理论 Git DAG 不会出现环；防御性兜底保证不丢节点
    for (let i = 0; i < n; i++) if (!emitted[i]) out.push(uniq[i])
  }
  return out
}

/** 统计严格拓扑违例数：任何已加载父提交的下标必须严格大于子提交下标（0 表示全部合规） */
export function countTopologyViolations(commits: CompactCommit[], indexBySha?: Map<string, number>): number {
  const pos = indexBySha ?? new Map<string, number>()
  if (!indexBySha) {
    for (let i = 0; i < commits.length; i++) pos.set(commits[i].sha, i)
  }
  let v = 0
  for (let i = 0; i < commits.length; i++) {
    for (const p of commits[i].parents) {
      const pi = pos.get(p)
      if (pi !== undefined && pi <= i) v++
    }
  }
  return v
}
