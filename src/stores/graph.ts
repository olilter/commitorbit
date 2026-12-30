import { defineStore } from 'pinia'
import { computed, markRaw, onScopeDispose, shallowRef, ref } from 'vue'
import type { UnlistenFn } from '@tauri-apps/api/event'
import type {
  CommitDetail,
  CompactCommit,
  DiffResult,
  MergePreview,
  RefInfo,
  RelationLink,
  RepoInfo,
  WorktreeOverview
} from '../core/types'
import {
  appendLayout,
  applyOffsets,
  computeMainChain,
  createLayoutState,
  type LayoutState,
  type Orientation
} from '../core/layout'
import {
  WORKTREE_SHA,
  buildLaneHints,
  composeDisplayCommits,
  isVirtualSha
} from '../core/refresh'
import { generateBenchmark } from '../core/benchmark'
import {
  compareCommits,
  fetchCommitDetail,
  fetchCommitDiff,
  fetchGraphPage,
  fetchStashDiff,
  fetchWorktreeDiff,
  fetchWorktreeOverview,
  isTauriRuntime,
  listenRepoChanged,
  openLocalRepository,
  previewMerge,
  refreshRepository,
  stopRepositoryWatch
} from '../services/git'

export type WorktreeScope = 'all' | 'unstaged' | 'staged'

export interface PrecheckItem extends MergePreview {
  key: string
  targetLabel: string
  sourceLabel: string
}

function sameRepoPath(a: string, b: string): boolean {
  const norm = (s: string) => s.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
  return norm(a) === norm(b)
}

export const useGraphStore = defineStore('graph', () => {
  const mode = ref<'benchmark' | 'local'>('benchmark')
  const loading = ref(false)
  const loadingMore = ref(false)
  const errorMsg = ref('')

  // 大数据数组一律 shallowRef + markRaw，绕过 Vue 深代理
  // local 模式下 commits 与 layout.nodes 顺序一致：虚拟节点在前，真实提交按拓扑序在后
  const commits = shallowRef<CompactCommit[]>([])
  const commitMap = markRaw(new Map<string, CompactCommit>())
  const refs = shallowRef<RefInfo[]>([])
  const defaultBranch = ref('main')
  const links = shallowRef<RelationLink[]>([])
  const layout = shallowRef<LayoutState | null>(null)
  const offsets = markRaw(new Map<string, { dx: number; dy: number }>())

  const orientation = ref<Orientation>('orbit')
  const selectedShas = ref<string[]>([])
  const hoverSha = ref<string | null>(null)
  const details = shallowRef<Record<string, CommitDetail>>({})
  const detailLoading = ref(false)

  const repoInfo = shallowRef<RepoInfo | null>(null)
  const nextCursor = ref<string | null>(null)
  const hasMore = ref(false)
  const totalLoaded = ref(0)

  // M2-A 实时监听与增量同步
  const liveWatch = ref(true)
  const syncing = ref(false)
  const lastSyncText = ref('')
  const autoSyncCount = ref(0)
  const pendingShift = shallowRef<{ dx: number; dy: number; seq: number } | null>(null)
  let shiftSeq = 0

  // M2-B Diff 状态（只保留当前视图的补丁，避免大 patch 无限缓存占内存）
  const activeDiff = shallowRef<DiffResult | null>(null)
  const activeDiffLoading = ref(false)
  const activeDiffError = ref('')
  const worktreeScope = ref<WorktreeScope>('all')
  const compareDiff = shallowRef<DiffResult | null>(null)
  const compareDiffLoading = ref(false)
  const compareDiffError = ref('')
  const compareThreeDot = ref(false)

  // M2-C / M2-D 工作区与预检
  const worktree = shallowRef<WorktreeOverview | null>(null)
  const precheckResults = shallowRef<PrecheckItem[]>([])
  const precheckLoading = ref(false)
  const mergeTargetBranch = ref('')
  const mergeSourceBranch = ref('')

  // 非响应式内部句柄
  let unlistenFn: UnlistenFn | null = null
  let refreshTimer: ReturnType<typeof setTimeout> | null = null
  let pendingRefreshAgain = false
  let diffSeq = 0
  let compareSeq = 0
  let openSeq = 0

  const metrics = ref({ dataMs: 0, layoutMs: 0, lastPageMs: 0 })
  const version = ref(0)
  const resetToken = ref(0)

  const stashes = computed(() => repoInfo.value?.stashes ?? [])
  const selectedCommit = computed(() => {
    if (selectedShas.value.length !== 1) return null
    const sha = selectedShas.value[0]
    return commitMap.get(sha) || null
  })
  const comparePair = computed(() => {
    if (selectedShas.value.length !== 2) return null
    return selectedShas.value
  })
  const virtualSelectedKind = computed(() => {
    if (selectedShas.value.length !== 1) return null
    const s = selectedShas.value[0]
    if (s === WORKTREE_SHA) return 'worktree'
    if (s.startsWith('STASH-')) return 'stash'
    return null
  })
  const selectedStashInfo = computed(() => {
    if (virtualSelectedKind.value !== 'stash') return null
    const sha = selectedShas.value[0]
    return stashes.value.find(s => s.virtualSha === sha) || null
  })

  function bump() { version.value++ }

  function takePendingShift() {
    const s = pendingShift.value
    pendingShift.value = null
    return s
  }

  function rebuildLayout(rawCommits: CompactCommit[], refList: RefInfo[], defBranch: string, keepCam: boolean, hints?: Map<string, { lane: number; colorIdx: number }>) {
    const t0 = performance.now()
    const st = createLayoutState(refList, defBranch, orientation.value)
    appendLayout(st, rawCommits, refList, defBranch, hints)
    computeMainChain(st, commitMap, defBranch, refList)
    applyOffsets(st, offsets)
    layout.value = markRaw(st)
    metrics.value.layoutMs = Math.round((performance.now() - t0) * 10) / 10
    void keepCam
    bump()
  }

  /** 本地模式下重建 display 数组与布局（保持旧节点泳道/偏移，并记录视角补偿位移） */
  function rebuildLocalPreserving(realCommits: CompactCommit[], compensate = true) {
    if (mode.value !== 'local') return
    const oldLayout = layout.value
    const hints = buildLaneHints(oldLayout)
    let anchorSha: string | null = null
    let oldBx = 0
    let oldBy = 0
    for (const c of realCommits) {
      const idx = oldLayout?.bySha.get(c.sha)
      if (idx !== undefined && oldLayout) {
        const n = oldLayout.nodes[idx]
        anchorSha = c.sha
        oldBx = n.bx
        oldBy = n.by
        break
      }
    }

    const wt = worktree.value
    const st = stashes.value
    const hs = repoInfo.value?.headSha ?? null
    const display = composeDisplayCommits(realCommits, wt, st, hs)
    commits.value = markRaw(display)
    rebuildLayout(display, refs.value, defaultBranch.value, true, hints)
    totalLoaded.value = realCommits.length

    if (compensate && anchorSha && layout.value) {
      const nIdx = layout.value.bySha.get(anchorSha)
      if (nIdx !== undefined) {
        const nn = layout.value.nodes[nIdx]
        const dx = nn.bx - oldBx
        const dy = nn.by - oldBy
        if (dx !== 0 || dy !== 0) pendingShift.value = { dx, dy, seq: ++shiftSeq }
      }
    }
  }

  function detachJsListener() {
    if (refreshTimer) {
      clearTimeout(refreshTimer)
      refreshTimer = null
    }
    if (unlistenFn) {
      unlistenFn()
      unlistenFn = null
    }
  }

  function stopListening() {
    detachJsListener()
    void stopRepositoryWatch().catch(() => {})
  }

  function startListening() {
    detachJsListener()
    if (!isTauriRuntime()) return
    void listenRepoChanged((payload) => {
      if (mode.value !== 'local' || !repoInfo.value || !liveWatch.value) return
      if (!sameRepoPath(payload.path, repoInfo.value.path)) return
      scheduleRefresh()
    }).then((fn) => {
      if (mode.value === 'local') unlistenFn = fn
      else fn()
    }).catch(() => {})
  }

  function scheduleRefresh() {
    if (refreshTimer) clearTimeout(refreshTimer)
    refreshTimer = setTimeout(() => {
      refreshTimer = null
      void performRefresh(true)
    }, 200)
  }

  onScopeDispose(() => stopListening())
  if (import.meta.hot) {
    import.meta.hot.dispose(() => stopListening())
  }

  function toggleSelect(sha: string, additive = false) {
    const cur = selectedShas.value.slice()
    const i = cur.indexOf(sha)
    if (i !== -1) {
      cur.splice(i, 1)
    } else if (additive || cur.length < 2) {
      cur.push(sha)
    } else {
      cur.splice(0, 1)
      cur.push(sha)
    }
    setSelection(cur)
  }

  function selectSingle(sha: string) {
    setSelection([sha])
  }

  function setSelection(shas: string[]) {
    selectedShas.value = shas.slice()
    for (const s of shas) {
      if (!isVirtualSha(s)) void loadDetail(s)
    }
    void refreshSelectionDiffs()
    syncLinks()
    bump()
  }

  function clearSelection() {
    selectedShas.value = []
    activeDiff.value = null
    compareDiff.value = null
    activeDiffError.value = ''
    compareDiffError.value = ''
    diffSeq++
    compareSeq++
    syncLinks()
    bump()
  }

  function syncLinks() {
    if (mode.value === 'benchmark') return
    const out: RelationLink[] = []
    const mergePairs = new Set<string>()
    for (const p of precheckResults.value) {
      const isClean = p.clean || p.alreadyUpToDate
      out.push({
        sourceSha: p.sourceSha,
        targetSha: p.targetSha,
        label: p.alreadyUpToDate ? '已包含' : p.clean ? '可干净合并' : `${p.conflictCount} 个冲突文件`,
        status: isClean ? 'clean' : 'conflict',
        kind: 'merge',
        conflictFiles: p.conflictFiles,
        detailHint: `${p.sourceLabel} 合入 ${p.targetLabel}${isClean ? '：三方合并无冲突（绿色实线弧）' : '：三方合并存在冲突（红色弧，悬停查看文件）'}`
      })
      mergePairs.add([p.sourceSha, p.targetSha].sort().join('|'))
    }
    if (selectedShas.value.length === 2) {
      const [a, b] = selectedShas.value
      const pairKey = [a, b].sort().join('|')
      if (!mergePairs.has(pairKey)) {
        out.push({ sourceSha: a, targetSha: b, label: '对比 1→2', status: 'reviewing', kind: 'compare' })
      }
    }
    links.value = out
  }

  async function loadDetail(sha: string) {
    if (details.value[sha] || mode.value !== 'local' || !repoInfo.value || isVirtualSha(sha)) return
    detailLoading.value = true
    try {
      const d = await fetchCommitDetail(repoInfo.value.path, sha)
      if (mode.value === 'local') details.value = { ...details.value, [sha]: d }
    } catch {
      // 非关键元信息失败不弹错误条，Diff 区有独立错误提示
    } finally {
      detailLoading.value = false
    }
  }

  async function refreshSelectionDiffs() {
    const sel = selectedShas.value
    if (mode.value !== 'local' || !repoInfo.value) return
    if (sel.length === 1) {
      compareDiff.value = null
      compareDiffError.value = ''
      if (sel[0] === WORKTREE_SHA) {
        await loadWorktreeDiff()
      } else if (sel[0].startsWith('STASH-')) {
        const st = stashes.value.find(s => s.virtualSha === sel[0])
        if (st) await loadStashDiff(st.oid)
      } else {
        await loadCommitDiff(sel[0])
      }
    } else if (sel.length === 2) {
      activeDiff.value = null
      activeDiffError.value = ''
      if (isVirtualSha(sel[0]) || isVirtualSha(sel[1])) {
        compareDiff.value = null
        compareDiffError.value = '工作区 / Stash 虚拟节点不支持双选对比，请单击选中其中一个查看其行级 Diff。'
        return
      }
      await loadCompareDiff()
    } else {
      activeDiff.value = null
      compareDiff.value = null
      activeDiffError.value = ''
      compareDiffError.value = ''
    }
  }

  async function loadCommitDiff(sha: string) {
    if (!repoInfo.value) return
    const path = repoInfo.value.path
    const req = ++diffSeq
    activeDiffLoading.value = true
    activeDiffError.value = ''
    try {
      const d = await fetchCommitDiff(path, sha)
      if (req !== diffSeq) return
      activeDiff.value = d
    } catch (e) {
      if (req !== diffSeq) return
      activeDiff.value = null
      activeDiffError.value = String(e)
    } finally {
      if (req === diffSeq) activeDiffLoading.value = false
    }
  }

  async function loadWorktreeDiff() {
    if (!repoInfo.value) return
    const path = repoInfo.value.path
    const req = ++diffSeq
    activeDiffLoading.value = true
    activeDiffError.value = ''
    try {
      const d = await fetchWorktreeDiff(path, worktreeScope.value)
      if (req !== diffSeq) return
      activeDiff.value = d
    } catch (e) {
      if (req !== diffSeq) return
      activeDiff.value = null
      activeDiffError.value = String(e)
    } finally {
      if (req === diffSeq) activeDiffLoading.value = false
    }
  }

  async function loadStashDiff(oid: string) {
    if (!repoInfo.value) return
    const path = repoInfo.value.path
    const req = ++diffSeq
    activeDiffLoading.value = true
    activeDiffError.value = ''
    try {
      const d = await fetchStashDiff(path, oid)
      if (req !== diffSeq) return
      activeDiff.value = d
    } catch (e) {
      if (req !== diffSeq) return
      activeDiff.value = null
      activeDiffError.value = String(e)
    } finally {
      if (req === diffSeq) activeDiffLoading.value = false
    }
  }

  async function loadCompareDiff() {
    if (!repoInfo.value || selectedShas.value.length !== 2) return
    const [a, b] = selectedShas.value
    if (isVirtualSha(a) || isVirtualSha(b)) return
    const path = repoInfo.value.path
    const req = ++compareSeq
    compareDiffLoading.value = true
    compareDiffError.value = ''
    try {
      const d = await compareCommits(path, a, b, compareThreeDot.value)
      if (req !== compareSeq) return
      compareDiff.value = d
    } catch (e) {
      if (req !== compareSeq) return
      compareDiff.value = null
      compareDiffError.value = String(e)
    } finally {
      if (req === compareSeq) compareDiffLoading.value = false
    }
  }

  function setWorktreeScope(scope: WorktreeScope) {
    if (worktreeScope.value === scope) return
    worktreeScope.value = scope
    if (selectedShas.value.length === 1 && selectedShas.value[0] === WORKTREE_SHA) {
      void loadWorktreeDiff()
    }
  }

  function setCompareThreeDot(v: boolean) {
    if (compareThreeDot.value === v) return
    compareThreeDot.value = v
    void loadCompareDiff()
  }

  function loadBenchmark(count = 100000, keepExisting = false) {
    loading.value = true
    errorMsg.value = ''
    try {
      if (!keepExisting || mode.value !== 'benchmark') {
        stopListening()
        worktree.value = null
        precheckResults.value = []
        activeDiff.value = null
        compareDiff.value = null
        autoSyncCount.value = 0
        lastSyncText.value = ''
      }
      const t0 = performance.now()
      const ds = generateBenchmark(count)
      const t1 = performance.now()
      if (keepExisting && layout.value && mode.value === 'benchmark' && commits.value.length > 0) {
        const oldLen = commits.value.length
        const slice = ds.commits.slice(oldLen)
        commits.value = [...commits.value, ...slice]
        for (const c of slice) commitMap.set(c.sha, c)
        appendLayout(layout.value, slice, ds.refs, 'main')
        computeMainChain(layout.value, commitMap, 'main', ds.refs)
        totalLoaded.value = commits.value.length
        metrics.value.dataMs = Math.round((t1 - t0) * 10) / 10
        metrics.value.layoutMs = Math.round((performance.now() - t1) * 10) / 10
        links.value = ds.links
        refs.value = ds.refs
        bump()
      } else {
        mode.value = 'benchmark'
        commits.value = markRaw(ds.commits)
        commitMap.clear()
        for (const c of ds.commits) commitMap.set(c.sha, c)
        refs.value = ds.refs
        defaultBranch.value = ds.defaultBranch
        links.value = ds.links
        repoInfo.value = null
        hasMore.value = false
        nextCursor.value = null
        selectedShas.value = []
        offsets.clear()
        rebuildLayout(ds.commits, ds.refs, ds.defaultBranch, false)
        metrics.value.dataMs = Math.round((t1 - t0) * 10) / 10
        totalLoaded.value = ds.commits.length
        resetToken.value++
      }
    } finally {
      loading.value = false
    }
  }

  async function openRepo(path: string) {
    if (!isTauriRuntime()) {
      errorMsg.value = '当前在纯浏览器预览中，无法调用本地 Rust 接口；请用 npm run tauri dev 启动桌面版以打开本地仓库。'
      return
    }
    const seq = ++openSeq
    stopListening()
    loading.value = true
    errorMsg.value = ''
    try {
      const [info, page] = await openLocalRepository(path)
      if (seq !== openSeq) return
      const wt = await fetchWorktreeOverview(info.path).catch(() => null)
      if (seq !== openSeq) return

      mode.value = 'local'
      repoInfo.value = info
      worktree.value = wt
      refs.value = info.refs
      defaultBranch.value = info.defaultBranch
      nextCursor.value = page.nextCursor
      hasMore.value = page.hasMore
      selectedShas.value = []
      details.value = {}
      offsets.clear()
      activeDiff.value = null
      compareDiff.value = null
      activeDiffError.value = ''
      compareDiffError.value = ''
      worktreeScope.value = 'all'
      compareThreeDot.value = false
      precheckResults.value = []
      autoSyncCount.value = 0
      lastSyncText.value = ''
      commitMap.clear()
      for (const c of page.commits) commitMap.set(c.sha, c)

      const display = composeDisplayCommits(page.commits, wt, info.stashes, info.headSha)
      commits.value = markRaw(display)
      rebuildLayout(display, info.refs, info.defaultBranch, false)
      totalLoaded.value = page.commits.length

      mergeTargetBranch.value = info.headBranch || info.defaultBranch
      const localBranches = info.refs.filter(r => r.kind === 'branch' && r.name !== mergeTargetBranch.value)
      mergeSourceBranch.value = localBranches[0]?.name || info.defaultBranch

      syncLinks()
      resetToken.value++
      startListening()
    } catch (e) {
      if (seq === openSeq) errorMsg.value = String(e)
    } finally {
      if (seq === openSeq) loading.value = false
    }
  }

  async function performRefresh(fromWatch = false) {
    if (mode.value !== 'local' || !repoInfo.value) return
    if (syncing.value) {
      pendingRefreshAgain = true
      return
    }
    syncing.value = true
    const seq = openSeq
    const path = repoInfo.value.path
    try {
      const realOld = commits.value.filter(c => !c.virtual)
      const loadedShas = realOld.slice(0, 20000).map(c => c.sha)
      const [res, wt] = await Promise.all([
        refreshRepository(path, loadedShas),
        fetchWorktreeOverview(path).catch(() => worktree.value)
      ])
      if (seq !== openSeq || mode.value !== 'local') return

      repoInfo.value = res.info
      refs.value = res.info.refs
      defaultBranch.value = res.info.defaultBranch
      worktree.value = wt

      if (res.historyRewritten) {
        // rebase / amend / reset 导致已加载提交消失：安全重建（保留仍存在的拖拽 offsets）
        const nextReal = res.headPage.commits
        commitMap.clear()
        for (const c of nextReal) commitMap.set(c.sha, c)
        nextCursor.value = res.headPage.nextCursor
        hasMore.value = res.headPage.hasMore
        details.value = {}
        rebuildLocalPreserving(nextReal, true)
        selectedShas.value = selectedShas.value.filter(s => isVirtualSha(s) || commitMap.has(s))
        void refreshSelectionDiffs()
        lastSyncText.value = '检测到历史改写，已保留拖拽并安全重排'
      } else {
        const seen = new Set(realOld.map(c => c.sha))
        const freshAdded: CompactCommit[] = []
        for (const c of res.added) {
          if (!seen.has(c.sha)) {
            seen.add(c.sha)
            freshAdded.push(c)
          }
        }
        for (const c of freshAdded) commitMap.set(c.sha, c)
        const nextReal = [...freshAdded, ...realOld]
        if (nextCursor.value !== null && Number(nextCursor.value) >= res.totalCount) {
          hasMore.value = false
        } else if (nextCursor.value !== null) {
          hasMore.value = true
        }
        rebuildLocalPreserving(nextReal, true)

        if (fromWatch) {
          if (freshAdded.length > 0 || res.info.headSha !== undefined) {
            autoSyncCount.value += 1
            lastSyncText.value = freshAdded.length > 0
              ? `自动生长 +${freshAdded.length} 个提交`
              : '已自动同步分支引用'
          }
        } else {
          lastSyncText.value = freshAdded.length > 0 ? `新增 ${freshAdded.length} 个提交` : '已刷新'
        }

        // 工作区 Diff 或新提交出现在当前选区时刷新当前 Diff 内容
        if (freshAdded.length > 0 || selectedShas.value[0] === WORKTREE_SHA) {
          void refreshSelectionDiffs()
        }
      }
      syncLinks()
      bump()
    } catch (e) {
      if (fromWatch) {
        lastSyncText.value = '自动同步暂时延迟（.git 正忙），稍后自动重试'
      } else {
        errorMsg.value = String(e)
      }
    } finally {
      syncing.value = false
      if (pendingRefreshAgain) {
        pendingRefreshAgain = false
        setTimeout(() => void performRefresh(fromWatch), 300)
      }
    }
  }

  function toggleLiveWatch() {
    liveWatch.value = !liveWatch.value
    if (liveWatch.value && mode.value === 'local') void performRefresh(true)
  }

  async function loadMoreLocal() {
    if (mode.value !== 'local' || !repoInfo.value || !hasMore.value || loadingMore.value || !layout.value || nextCursor.value === null) return
    loadingMore.value = true
    try {
      const t0 = performance.now()
      const page = await fetchGraphPage(repoInfo.value.path, nextCursor.value, 500)
      const newCommits = page.commits.filter(c => !commitMap.has(c.sha))
      const nextReal = [...commits.value.filter(c => !c.virtual), ...newCommits]
      for (const c of newCommits) commitMap.set(c.sha, c)
      // 已有节点位置严格不变，仅向尾部 appendLayout 追加更早历史切片
      appendLayout(layout.value, newCommits, refs.value, defaultBranch.value)
      computeMainChain(layout.value, commitMap, defaultBranch.value, refs.value)
      for (const c of newCommits) {
        const idx = layout.value.bySha.get(c.sha)
        if (idx === undefined) continue
        const n = layout.value.nodes[idx]
        const off = offsets.get(n.sha)
        if (off) { n.x = n.bx + off.dx; n.y = n.by + off.dy }
      }
      commits.value = markRaw(composeDisplayCommits(nextReal, worktree.value, stashes.value, repoInfo.value.headSha))
      nextCursor.value = page.nextCursor
      hasMore.value = page.hasMore
      totalLoaded.value = nextReal.length
      metrics.value.lastPageMs = Math.round((performance.now() - t0) * 10) / 10
      bump()
    } catch (e) {
      errorMsg.value = String(e)
    } finally {
      loadingMore.value = false
    }
  }

  function switchOrientation(next: Orientation) {
    if (orientation.value === next) return
    orientation.value = next
    offsets.clear()
    if (mode.value === 'local') {
      // 切换方向是允许全量重排的三种场景之一
      rebuildLayout(commits.value, refs.value, defaultBranch.value, false)
    } else {
      rebuildLayout(commits.value, refs.value, defaultBranch.value, false)
    }
    resetToken.value++
  }

  function branchLabelForSha(sha: string, fallback: string): string {
    const b = refs.value.find(r => r.kind === 'branch' && r.sha === sha)
    return b ? b.name : fallback
  }

  async function runMergePrecheck(targetRev: string, sourceRev: string, targetLabel?: string, sourceLabel?: string) {
    if (mode.value !== 'local' || !repoInfo.value) return null
    if (isVirtualSha(targetRev) || isVirtualSha(sourceRev)) {
      errorMsg.value = '合并预检仅支持真实提交或分支，不能对工作区/Stash 虚拟节点做预检。'
      return null
    }
    precheckLoading.value = true
    try {
      const p = await previewMerge(repoInfo.value.path, targetRev, sourceRev)
      const tLabel = targetLabel || branchLabelForSha(p.targetSha, targetRev.slice(0, 7))
      const sLabel = sourceLabel || branchLabelForSha(p.sourceSha, sourceRev.slice(0, 7))
      const item: PrecheckItem = {
        ...p,
        key: `${p.targetSha}->${p.sourceSha}`,
        targetLabel: tLabel,
        sourceLabel: sLabel
      }
      const next = [item, ...precheckResults.value.filter(x => x.key !== item.key)].slice(0, 8)
      precheckResults.value = markRaw(next)
      syncLinks()
      bump()
      return item
    } catch (e) {
      errorMsg.value = String(e)
      return null
    } finally {
      precheckLoading.value = false
    }
  }

  function runPrecheckSelected(direction: '2to1' | '1to2') {
    if (selectedShas.value.length !== 2) return
    const [a, b] = selectedShas.value
    if (direction === '2to1') {
      void runMergePrecheck(a, b, `① ${a.slice(0, 7)}`, `② ${b.slice(0, 7)}`)
    } else {
      void runMergePrecheck(b, a, `② ${b.slice(0, 7)}`, `① ${a.slice(0, 7)}`)
    }
  }

  function runPrecheckBranches() {
    const t = mergeTargetBranch.value.trim()
    const s = mergeSourceBranch.value.trim()
    if (!t || !s) {
      errorMsg.value = '请先选择合并的目标分支与源分支'
      return
    }
    void runMergePrecheck(t, s, t, s)
  }

  function removePrecheck(key: string) {
    precheckResults.value = markRaw(precheckResults.value.filter(x => x.key !== key))
    syncLinks()
    bump()
  }

  function clearPrechecks() {
    precheckResults.value = markRaw([])
    syncLinks()
    bump()
  }

  // 首次获取 store 时同步生成默认 10 万星轨
  loadBenchmark(100000)

  return {
    mode, loading, loadingMore, errorMsg,
    commits, commitMap, refs, defaultBranch, links, layout, offsets,
    orientation, selectedShas, hoverSha, details, detailLoading,
    repoInfo, nextCursor, hasMore, totalLoaded, metrics, version, resetToken,
    selectedCommit, comparePair, stashes, virtualSelectedKind, selectedStashInfo,
    liveWatch, syncing, lastSyncText, autoSyncCount, pendingShift,
    activeDiff, activeDiffLoading, activeDiffError, worktreeScope,
    compareDiff, compareDiffLoading, compareDiffError, compareThreeDot,
    worktree, precheckResults, precheckLoading, mergeTargetBranch, mergeSourceBranch,
    loadBenchmark, openRepo, loadMoreLocal, toggleSelect, selectSingle, clearSelection,
    switchOrientation, bump, takePendingShift,
    performRefresh, toggleLiveWatch, stopListening,
    setWorktreeScope, setCompareThreeDot, refreshSelectionDiffs,
    runMergePrecheck, runPrecheckSelected, runPrecheckBranches, removePrecheck, clearPrechecks
  }
})
