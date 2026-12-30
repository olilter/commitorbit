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
      subject: `未提交改动（已暂存 ${worktree.staged} · 未暂存 ${worktree.unstaged} · 未跟踪 ${worktree.untracked}）`,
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
