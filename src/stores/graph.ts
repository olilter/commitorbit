import { defineStore } from 'pinia'
import { computed, markRaw, onScopeDispose, shallowRef, ref } from 'vue'
import type { UnlistenFn } from '@tauri-apps/api/event'
import type {
  CommitDetail,
  CommitDone,
  CompactCommit,
  DiffResult,
  DivergenceResult,
  FileConflictSides,
  MergePreview,
  RefInfo,
  RelationLink,
  RepoInfo,
  UndoEntry,
  WorktreeChanges,
  WorktreeOverview
} from '../core/types'
import { analyzeConflictOverlap, createDegradedConflictAnalysis, type ConflictLineAnalysis } from '../core/conflict'
import { isStagedChange, validateCommitMessage } from '../core/commit'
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
  isVirtualSha,
  orderCommitsTopologically
} from '../core/refresh'
import {
  analyzeDivergence,
  commitWorktree,
  compareCommits,
  createBranch,
  createTag,
  fetchCommitDetail,
  fetchCommitDiff,
  fetchGraphPage,
  fetchStashDiff,
  fetchWorktreeChanges,
  fetchWorktreeDiff,
  fetchWorktreeOverview,
  findConflictCommits,
  formatIpcError,
  getFileConflictSides,
  isTauriRuntime,
  listenRepoChanged,
  listUndoStack,
  openLocalRepository,
  previewMerge,
  refreshRepository,
  stageAllPaths,
  stagePaths,
  stopRepositoryWatch,
  switchBranch,
  undoLast,
  unstageAllPaths,
  unstagePaths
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

function repoDraftKey(path: string): string {
  return path.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
}

export const useGraphStore = defineStore('graph', () => {
  const mode = ref<'local'>('local')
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

  // M3 本地写操作状态（按钮 loading、防重复点击、非阻塞结果提示）
  const opsBusy = ref(false)
  const opsNotice = ref('')
  const opsError = ref('')
  const undoStack = shallowRef<UndoEntry[]>([])

  // M5 提交工作台：文件级状态 / 提交信息草稿（按仓库路径保存，刷新不清空）/ 本次提交预览
  const worktreeChanges = shallowRef<WorktreeChanges | null>(null)
  const worktreeChangesLoading = ref(false)
  const worktreeChangesError = ref('')
  const commitMessage = ref('')
  const commitDrafts = new Map<string, string>()
  const commitBusy = ref(false)
  const commitNotice = ref('')
  const commitError = ref('')
  const commitPreview = shallowRef<DiffResult | null>(null)
  const commitPreviewLoading = ref(false)
  const commitPreviewError = ref('')
  let wtChangesSeq = 0
  let commitPreviewSeq = 0

  // M3-C 冲突来源高亮：大 Set 用 markRaw 非深响应式保存，通过 highlightVersion 轻量通知渲染器
  const highlightSourceSet = markRaw(new Set<string>())
  const highlightTargetSet = markRaw(new Set<string>())
  const highlightVersion = ref(0)
  const highlightLoadingKey = ref<string | null>(null)
  const highlightMeta = shallowRef<{
    key: string
    sourceLabel: string
    targetLabel: string
    mergeBase: string
  } | null>(null)
  let hlReqSeq = 0

  // M4-A 分叉归因（独立于当前选区持久展示，点击归因列表中的提交不会把卡片冲掉）
  const divergence = shallowRef<(DivergenceResult & { aLabel: string; bLabel: string }) | null>(null)
  const divergenceLoading = ref(false)
  const divergenceError = ref('')
  const divergenceASet = markRaw(new Set<string>())
  const divergenceBSet = markRaw(new Set<string>())
  let divReqSeq = 0

  // M4-B 单文件冲突行级归因
  const fileConflictSides = shallowRef<FileConflictSides | null>(null)
  const fileConflictAnalysis = shallowRef<ConflictLineAnalysis | null>(null)
  const fileConflictLoading = ref(false)
  const fileConflictError = ref('')
  const fileConflictKey = ref('')
  const fileConflictSeqToken = ref(0)
  let fcReqSeq = 0
  let fcWorker: Worker | null = null
  let fcWorkerTimer: ReturnType<typeof setTimeout> | null = null
  let fcWorkerMsgSeq = 0
  let fcWorkerCancel: (() => void) | null = null

  function terminateConflictWorker() {
    if (fcWorkerTimer) {
      clearTimeout(fcWorkerTimer)
      fcWorkerTimer = null
    }
    if (fcWorker) {
      fcWorker.terminate()
      fcWorker = null
    }
    const cancel = fcWorkerCancel
    fcWorkerCancel = null
    if (cancel) cancel()
  }

  /** 在 Web Worker 中执行行级区间重叠归因（不阻塞主线程）；超时或 Worker 不可用时安全降级 */
  function runConflictAnalysisOffThread(sides: FileConflictSides, targetLabel: string, sourceLabel: string): Promise<ConflictLineAnalysis> {
    const opts = { mergeBase: sides.mergeBase, targetLabel, sourceLabel }
    const fallbackReason = '行级重叠分析耗时超过安全上限（8 秒），已自动终止并降级展示原始两侧 Diff；是否冲突请以合并预检结果为准。'

    if (typeof Worker === 'undefined') {
      return Promise.resolve().then(() => analyzeConflictOverlap(sides.file, sides.targetSide.patch, sides.sourceSide.patch, opts))
    }

    return new Promise<ConflictLineAnalysis>((resolve) => {
      terminateConflictWorker()
      let settled = false
      let worker: Worker | null = null
      const finish = (res: ConflictLineAnalysis) => {
        if (settled) return
        settled = true
        if (fcWorkerTimer) { clearTimeout(fcWorkerTimer); fcWorkerTimer = null }
        if (worker) worker.terminate()
        if (fcWorker === worker) fcWorker = null
        fcWorkerCancel = null
        resolve(res)
      }
      fcWorkerCancel = () => finish(createDegradedConflictAnalysis(sides.file, sides.mergeBase, targetLabel, sourceLabel, '已取消行级重叠分析。'))
      try {
        worker = new Worker(new URL('../workers/conflict.worker.ts', import.meta.url), { type: 'module' })
        fcWorker = worker
        const id = ++fcWorkerMsgSeq
        fcWorkerTimer = setTimeout(() => {
          finish(createDegradedConflictAnalysis(sides.file, sides.mergeBase, targetLabel, sourceLabel, fallbackReason))
        }, 8000)
        worker.onmessage = (ev: MessageEvent<{ id: number; ok: boolean; result?: ConflictLineAnalysis; error?: string }>) => {
          if (ev.data.id !== id) return
          if (ev.data.ok && ev.data.result) finish(ev.data.result)
          else finish(createDegradedConflictAnalysis(sides.file, sides.mergeBase, targetLabel, sourceLabel, `行级重叠分析出现异常（${ev.data.error || '未知错误'}），已降级展示原始两侧 Diff，是否冲突请以合并预检为准。`))
        }
        worker.onerror = () => {
          // Worker 构建/加载失败时退回主线程纯函数（正常浏览器/Tauri 构建不会走到这里）
          if (settled) return
          settled = true
          if (fcWorkerTimer) { clearTimeout(fcWorkerTimer); fcWorkerTimer = null }
          worker?.terminate()
          if (fcWorker === worker) fcWorker = null
          resolve(analyzeConflictOverlap(sides.file, sides.targetSide.patch, sides.sourceSide.patch, opts))
        }
        const payload = { id, file: sides.file, targetPatch: sides.targetSide.patch, sourcePatch: sides.sourceSide.patch, opts }
        worker.postMessage(payload)
      } catch {
        finish(analyzeConflictOverlap(sides.file, sides.targetSide.patch, sides.sourceSide.patch, opts))
      }
    })
  }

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
  /** 已暂存条目数（提交按钮可用性与预览区提示都依赖它） */
  const stagedCount = computed(() => {
    const w = worktreeChanges.value
    if (!w) return 0
    // 4MiB 截断时 entries 可能漏掉已暂存条目：优先后端 diff --cached 精确统计（R9-4）
    if (typeof w.stagedCount === 'number') return w.stagedCount
    return (w.entries ?? []).filter(isStagedChange).length
  })
  /** 最近提交标题（最多 50 条，去重），用于提交信息 datalist 联想（纯前端，无需后端接口） */
  const recentSubjects = computed<string[]>(() => {
    const seen = new Set<string>()
    for (const c of commits.value) {
      if (c.virtual) continue
      const s = c.subject?.trim()
      if (s && !seen.has(s)) {
        seen.add(s)
        if (seen.size >= 50) break
      }
    }
    return [...seen]
  })

  const conflictHighlightSummary = computed(() => {
    void highlightVersion.value
    void version.value // 翻页 / 刷新增加已加载提交后，自动重算已命中数
    const meta = highlightMeta.value
    if (!meta) return null
    let loadedSource = 0
    for (const s of highlightSourceSet) if (commitMap.has(s)) loadedSource++
    let loadedTarget = 0
    for (const s of highlightTargetSet) if (commitMap.has(s)) loadedTarget++
    const sourceTotal = highlightSourceSet.size
    const targetTotal = highlightTargetSet.size
    return {
      ...meta,
      sourceTotal,
      targetTotal,
      loadedSource,
      loadedTarget,
      total: sourceTotal + targetTotal,
      loadedTotal: loadedSource + loadedTarget
    }
  })

  const firstLoadedHighlightSha = computed(() => {
    void highlightVersion.value
    void version.value
    for (const s of highlightSourceSet) if (commitMap.has(s)) return s
    for (const s of highlightTargetSet) if (commitMap.has(s)) return s
    return null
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
    // NEW-2：先递增序号再复位 loading，旧请求的 finally 因 token 失效跳过复位也不会卡住加载态
    activeDiffLoading.value = false
    compareDiffLoading.value = false
    diffSeq++
    compareSeq++
    syncLinks()
    bump()
  }

  function syncLinks() {
    const out: RelationLink[] = []
    const mergePairs = new Set<string>()
    for (const p of precheckResults.value) {
      const isClean = p.clean || p.alreadyUpToDate
      const label = p.alreadyUpToDate
        ? '已包含'
        : p.clean
          ? '可干净合并'
          : p.note
            ? '预检超时（保守按冲突）'
            : p.truncated
              ? `冲突很多（已截断）`
              : `${p.conflictCount} 个冲突文件`
      out.push({
        sourceSha: p.sourceSha,
        targetSha: p.targetSha,
        label,
        status: isClean ? 'clean' : 'conflict',
        kind: 'merge',
        conflictFiles: p.conflictFiles,
        detailHint: `${p.sourceLabel} 合入 ${p.targetLabel}${
          isClean
            ? '：三方合并无冲突（绿色实线弧）'
            : p.note
              ? '：合并预检超时，系统保守按存在冲突处理且不列出冲突文件（红色弧）；请用真实 git merge 或缩小分支差异范围复核'
              : p.truncated
                ? '：冲突文件过多，预检输出超过 4MB 已截断；系统保守按冲突展示，绝不会误判为可干净合并（红色弧）'
                : '：三方合并存在冲突（红色弧，悬停查看文件）'
        }`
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
    // P2-4：选区每次变化（含清空、双虚拟早退、stash 失效等所有分支）统一在入口递增序号，使过期 IPC 响应失效
    const sel = selectedShas.value
    const dToken = ++diffSeq
    const cToken = ++compareSeq
    if (mode.value !== 'local' || !repoInfo.value) return
    if (sel.length === 1) {
      compareDiff.value = null
      compareDiffError.value = ''
      compareDiffLoading.value = false
      if (sel[0] === WORKTREE_SHA) {
        // M5：选中工作区节点才加载文件级状态与暂存预览（选中真实提交不触发 get_worktree_changes）
        void loadWorktreeChanges()
        await loadWorktreeDiff(dToken)
      } else if (sel[0].startsWith('STASH-')) {
        const st = stashes.value.find(s => s.virtualSha === sel[0])
        if (st) await loadStashDiff(st.oid, dToken)
        else {
          activeDiff.value = null
          activeDiffLoading.value = false
          activeDiffError.value = '该 Stash 已不存在（可能已被外部 pop/drop），请重新选择其他节点。'
        }
      } else {
        await loadCommitDiff(sel[0], dToken)
      }
    } else if (sel.length === 2) {
      activeDiff.value = null
      activeDiffError.value = ''
      activeDiffLoading.value = false
      if (isVirtualSha(sel[0]) || isVirtualSha(sel[1])) {
        compareDiff.value = null
        compareDiffLoading.value = false
        compareDiffError.value = '工作区 / Stash 虚拟节点不支持双选对比，请单击选中其中一个查看其行级 Diff。'
        return
      }
      // M4-A：双选两个真实提交时自动计算分叉归因（不抢占相机视角）
      void runDivergenceFor(sel[0], sel[1])
      await loadCompareDiff(cToken)
    } else {
      activeDiff.value = null
      compareDiff.value = null
      activeDiffError.value = ''
      compareDiffError.value = ''
      activeDiffLoading.value = false
      compareDiffLoading.value = false
    }
  }

  async function loadCommitDiff(sha: string, token?: number) {
    if (!repoInfo.value) return
    const path = repoInfo.value.path
    const req = token ?? ++diffSeq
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

  async function loadWorktreeDiff(token?: number) {
    if (!repoInfo.value) return
    const path = repoInfo.value.path
    const req = token ?? ++diffSeq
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

  async function loadStashDiff(oid: string, token?: number) {
    if (!repoInfo.value) return
    const path = repoInfo.value.path
    const req = token ?? ++diffSeq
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

  async function loadCompareDiff(token?: number) {
    if (!repoInfo.value || selectedShas.value.length !== 2) return
    const [a, b] = selectedShas.value
    if (isVirtualSha(a) || isVirtualSha(b)) return
    const path = repoInfo.value.path
    const req = token ?? ++compareSeq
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

  async function openRepo(path: string) {
    if (!isTauriRuntime()) {
      errorMsg.value = '当前在纯浏览器预览中，无法调用本地 Rust 接口；请用 npm run tauri dev 启动桌面版以打开本地仓库。'
      return
    }
    const seq = ++openSeq
    // 记下旧仓库路径：用于切换仓库时保存旧草稿（下方 repoInfo 很快会被覆盖）
    const prevRepoPath = repoInfo.value?.path ?? ''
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
      activeDiffLoading.value = false
      compareDiffLoading.value = false
      diffSeq++
      compareSeq++
      worktreeScope.value = 'all'
      compareThreeDot.value = false
      precheckResults.value = []
      autoSyncCount.value = 0
      lastSyncText.value = ''
      opsNotice.value = ''
      opsError.value = ''
      undoStack.value = []
      // M5 切换仓库：仅在真正换仓时保存旧仓库草稿并恢复新仓库草稿；
      // 重开同一仓库（A→A）必须保留正在编辑的草稿，不得被空条目覆盖（R9-3）；首次打开才清空
      if (prevRepoPath && !sameRepoPath(prevRepoPath, info.path)) {
        commitDrafts.set(repoDraftKey(prevRepoPath), commitMessage.value)
        commitMessage.value = commitDrafts.get(repoDraftKey(info.path)) ?? ''
      } else if (!prevRepoPath) {
        commitMessage.value = ''
      }
      worktreeChanges.value = null
      worktreeChangesError.value = ''
      worktreeChangesLoading.value = false
      commitNotice.value = ''
      commitError.value = ''
      commitPreview.value = null
      commitPreviewError.value = ''
      commitPreviewLoading.value = false
      commitBusy.value = false
      wtChangesSeq++
      commitPreviewSeq++
      clearConflictHighlight()
      clearDivergenceHighlight()
      closeFileConflictAttribution()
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
      try { localStorage.setItem('commitorbit.lastRepoPath', info.path) } catch { /* 隐私模式忽略 */ }
      startListening()
      void refreshUndoStack()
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
      // 传已加载 SHA（≤5 万全传；更多时传头 2.5 万 + 尾 2.5 万）供后端精确判定历史改写
      const loadedShas = realOld.length <= 50000
        ? realOld.map(c => c.sha)
        : [...realOld.slice(0, 25000), ...realOld.slice(-25000)].map(c => c.sha)
      const [res, wt] = await Promise.all([
        refreshRepository(path, loadedShas),
        fetchWorktreeOverview(path).catch(() => worktree.value)
      ])
      if (seq !== openSeq || mode.value !== 'local') return

      // 在覆盖 commitMap / refs 前计算「已加载提交上的分支/标签徽标签名」
      const refSig = (list: RefInfo[]) =>
        list
          .filter(r => r.kind !== 'stash' && commitMap.has(r.sha))
          .map(r => `${r.fullName}:${r.sha}${r.isHead ? '*' : ''}`)
          .sort()
          .join('|')
      const prevRefSig = refSig(refs.value)
      const newRefSig = refSig(res.info.refs)
      const prevVirtualSig = commits.value.filter(c => c.virtual).map(c => c.sha).join('|')

      repoInfo.value = res.info
      refs.value = res.info.refs
      defaultBranch.value = res.info.defaultBranch
      worktree.value = wt

      // 无新增或拓扑/徽标/虚拟节点集合未变时：只原地更新虚拟节点文案，不全量重排
      const updateVirtualNodesInPlace = (nextReal: CompactCommit[]) => {
        const nextDisplay = composeDisplayCommits(nextReal, wt, stashes.value, res.info.headSha)
        for (let i = 0; i < nextDisplay.length; i++) {
          const vc = nextDisplay[i]
          if (!vc.virtual) break
          const idx = layout.value?.bySha.get(vc.sha)
          if (idx !== undefined && layout.value) {
            const node = layout.value.nodes[idx]
            if (node) {
              node.subject = vc.subject
              node.tags = vc.refs ? vc.refs.slice() : []
            }
          }
          commits.value[i] = vc
        }
        bump()
      }

      const addedTotal = res.addedTotal ?? res.added.length
      const hasAdded = res.addedTruncated || addedTotal > 0 || res.added.length > 0
      // R4-1：仅当后端确认 added 未截断且为新 order 纯前缀时，前插 added 才不会跳过交错在其中的未加载旧提交
      const prefixFastPath = hasAdded && !res.addedTruncated && res.addedIsPrefix === true

      if (res.historyRewritten) {
        // rebase / amend / reset 导致已加载提交消失：后端按已加载数量恢复历史切片（不再静默裁到 2000）
        const nextReal = res.headPage.commits
        commitMap.clear()
        for (const c of nextReal) commitMap.set(c.sha, c)
        nextCursor.value = res.headPage.nextCursor
        hasMore.value = res.headPage.hasMore
        details.value = {}
        rebuildLocalPreserving(nextReal, true)
        selectedShas.value = selectedShas.value.filter(s => isVirtualSha(s) || commitMap.has(s))
        void refreshSelectionDiffs()
        lastSyncText.value = `检测到历史改写，已恢复 ${nextReal.length} 个已加载提交并安全重排`
      } else if (prefixFastPath) {
        // R4-1 / R4-3 前缀快路径：增量前插 freshAdded，commitMap 不清空（保留全部已加载旧提交、5 万上限也不挤出最旧提交、选区自然保留）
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

        // added 恰好占满新 order 头部 freshAdded.length 个位置，旧游标同步偏移该长度即可连续翻页、零缺口
        if (nextCursor.value !== null) {
          const curOffset = Number(nextCursor.value)
          if (Number.isFinite(curOffset)) {
            const shifted = curOffset + freshAdded.length
            nextCursor.value = String(shifted)
            hasMore.value = shifted < res.totalCount
          }
        }

        const nextVirtualSig = composeDisplayCommits(nextReal, wt, stashes.value, res.info.headSha)
          .filter(c => c.virtual).map(c => c.sha).join('|')
        if (freshAdded.length > 0 || prevRefSig !== newRefSig || prevVirtualSig !== nextVirtualSig) {
          rebuildLocalPreserving(nextReal, true)
        } else {
          updateVirtualNodesInPlace(nextReal)
        }

        if (fromWatch) {
          autoSyncCount.value += 1
          if (freshAdded.length > 0 || prevRefSig !== newRefSig) {
            lastSyncText.value = freshAdded.length > 0
              ? `自动生长 +${freshAdded.length} 个提交`
              : '已自动同步分支引用'
          } else {
            lastSyncText.value = '已自动同步工作区状态'
          }
        } else {
          lastSyncText.value = freshAdded.length > 0 ? `新增 ${freshAdded.length} 个提交` : '已刷新（拓扑无变化）'
        }

        // R4-2：选区未变时不重取普通提交 Diff（避免加载闪烁）；仅选中工作区虚拟节点时同步工作区 Diff
        if (selectedShas.value[0] === WORKTREE_SHA) {
          void refreshSelectionDiffs()
        }
      } else if (hasAdded) {
        // NEW-1 / NEW-4 非前缀/截断兜底：DateOrder 下新增与未加载旧历史交错或 added 超 2000 截断时，
        // 严禁按 freshAdded.length 偏移游标（会跳过交错区间内的旧提交），改用后端 headPage 一致前缀切片整体替换重建。
        const nextReal = res.headPage.commits
        commitMap.clear()
        for (const c of nextReal) commitMap.set(c.sha, c)
        nextCursor.value = res.headPage.nextCursor
        hasMore.value = res.headPage.hasMore
        rebuildLocalPreserving(nextReal, true)
        const prevSel = selectedShas.value.join('|')
        selectedShas.value = selectedShas.value.filter(s => isVirtualSha(s) || commitMap.has(s))
        // R4-2：仅选区实际变化或选中工作区节点时重取 Diff，不因 addedTotal > 0 无条件重取
        if (selectedShas.value.join('|') !== prevSel || selectedShas.value[0] === WORKTREE_SHA) {
          void refreshSelectionDiffs()
        }
        if (fromWatch) {
          autoSyncCount.value += 1
          lastSyncText.value = addedTotal > 0
            ? (res.addedTruncated
                ? `自动生长 +${addedTotal} 个提交（已同步 ${nextReal.length} 条一致切片）`
                : `自动生长 +${addedTotal} 个提交`)
            : '已自动同步工作区状态'
        } else if (res.addedTruncated) {
          lastSyncText.value = `新增提交较多（共 ${addedTotal} 个新提交），已同步最新一致切片 ${nextReal.length} 条，其余可向左滚动继续加载`
        } else {
          lastSyncText.value = `新增 ${addedTotal} 个提交`
        }
      } else {
        const nextReal = realOld
        const nextVirtualSig = composeDisplayCommits(nextReal, wt, stashes.value, res.info.headSha)
          .filter(c => c.virtual).map(c => c.sha).join('|')

        if (prevRefSig !== newRefSig || prevVirtualSig !== nextVirtualSig) {
          rebuildLocalPreserving(nextReal, true)
        } else {
          updateVirtualNodesInPlace(nextReal)
        }

        if (fromWatch) {
          autoSyncCount.value += 1
          lastSyncText.value = prevRefSig !== newRefSig ? '已自动同步分支引用' : '已自动同步工作区状态'
        } else {
          lastSyncText.value = '已刷新（拓扑无变化）'
        }

        if (selectedShas.value[0] === WORKTREE_SHA) {
          void refreshSelectionDiffs()
        }
      }
      // 选区自愈：虚拟节点（UNCOMMITTED / STASH-*）可能因「提交后工作区干净」「stash 被 pop/drop」或外部命令而消失，
      // 若选区仍保留已不存在的 SHA，会留下幽灵选区（右栏停在已消失的「工作区未提交」，甚至与真实提交组成双选）。
      // 按刷新后的 commits（含现存虚拟节点）回收失效选区；仍有剩余改动时 UNCOMMITTED 仍存在，选区保留（F4 语义不变）。
      {
        const validShas = new Set(commits.value.map(c => c.sha))
        const nextSel = selectedShas.value.filter(s => validShas.has(s))
        if (nextSel.length !== selectedShas.value.length) {
          selectedShas.value = nextSel
          if (nextSel.length === 0) {
            activeDiff.value = null
            compareDiff.value = null
            activeDiffError.value = ''
            compareDiffError.value = ''
            activeDiffLoading.value = false
            compareDiffLoading.value = false
            diffSeq++
            compareSeq++
          }
          void refreshSelectionDiffs()
          syncLinks()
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
      // P2-5 空页保护：游标落在已加载区间时会连续拿到 0 条新提交，自动连续拉取直到拿到新提交或游标前进超限
      let curCursor: string | null = nextCursor.value
      let moreFlag: boolean = hasMore.value
      const newCommits: CompactCommit[] = []
      const MAX_EMPTY_PAGE_FETCHES = 8
      for (let attempt = 0; attempt < MAX_EMPTY_PAGE_FETCHES && curCursor !== null && moreFlag; attempt++) {
        const page = await fetchGraphPage(repoInfo.value.path, curCursor, 500)
        for (const c of page.commits) {
          if (!commitMap.has(c.sha) && !newCommits.some(x => x.sha === c.sha)) newCommits.push(c)
        }
        curCursor = page.nextCursor
        moreFlag = page.hasMore
        if (newCommits.length > 0) break
      }
      const realOld = commits.value.filter(c => !c.virtual)
      const nextReal = [...realOld, ...newCommits]

      // 拓扑保护：若新切片引用了已加载的早期父节点（offset 漂移兜底场景），
      // 必须先做稳定拓扑排序让新提交排到其已加载父节点之前，再保位置重建，不能直接拼到尾部（NEW-3）。
      const parentAlreadyLoaded = newCommits.some(c => c.parents.some(p => {
        const pi = layout.value?.bySha.get(p)
        return pi !== undefined && pi < layout.value!.count
      }))

      for (const c of newCommits) commitMap.set(c.sha, c)
      if (parentAlreadyLoaded) {
        const orderedReal = orderCommitsTopologically(nextReal)
        rebuildLocalPreserving(orderedReal, true)
      } else if (newCommits.length > 0) {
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
      }
      nextCursor.value = curCursor
      hasMore.value = moreFlag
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
    if (highlightMeta.value?.key === key) clearConflictHighlight()
    if (fileConflictKey.value === key) closeFileConflictAttribution()
    precheckResults.value = markRaw(precheckResults.value.filter(x => x.key !== key))
    syncLinks()
    bump()
  }

  function clearPrechecks() {
    clearConflictHighlight()
    closeFileConflictAttribution()
    precheckResults.value = markRaw([])
    syncLinks()
    bump()
  }

  // ---------- M3-C 冲突来源提交高亮 ----------

  function clearConflictHighlight() {
    hlReqSeq++
    highlightSourceSet.clear()
    highlightTargetSet.clear()
    highlightMeta.value = null
    highlightLoadingKey.value = null
    highlightVersion.value++
  }

  async function toggleConflictHighlight(item: PrecheckItem): Promise<void> {
    if (highlightMeta.value?.key === item.key) {
      clearConflictHighlight()
      return
    }
    if (mode.value !== 'local' || !repoInfo.value) {
      errorMsg.value = '请打开本地真实仓库后再定位冲突来源提交。'
      return
    }
    if (!item.conflictFiles.length) {
      errorMsg.value = '该预检没有可用的冲突文件列表，无法定位来源提交。'
      return
    }
    if (highlightLoadingKey.value) return
    const req = ++hlReqSeq
    highlightLoadingKey.value = item.key
    errorMsg.value = ''
    const path = repoInfo.value.path
    try {
      const res = await findConflictCommits(path, item.targetSha, item.sourceSha, item.conflictFiles)
      if (req !== hlReqSeq || mode.value !== 'local') return
      clearDivergenceHighlight()
      highlightSourceSet.clear()
      for (const s of res.sourceShas) highlightSourceSet.add(s)
      highlightTargetSet.clear()
      for (const s of res.targetShas) highlightTargetSet.add(s)
      highlightMeta.value = {
        key: item.key,
        sourceLabel: item.sourceLabel,
        targetLabel: item.targetLabel,
        mergeBase: res.mergeBase
      }
      highlightVersion.value++
      // 若来源提交在已加载范围内，自动聚焦第一个来源提交方便立即查看
      let firstSha: string | null = null
      for (const s of res.sourceShas) if (commitMap.has(s)) { firstSha = s; break }
      if (!firstSha) for (const s of res.targetShas) if (commitMap.has(s)) { firstSha = s; break }
      if (firstSha) selectSingle(firstSha)
    } catch (e) {
      if (req === hlReqSeq) errorMsg.value = formatIpcError(e)
    } finally {
      if (req === hlReqSeq) highlightLoadingKey.value = null
    }
  }

  // ---------- M3 本地写操作封装（写后立即主动刷新，不等 350ms 防抖） ----------

  async function executeWriteOp(
    task: (path: string) => Promise<RepoInfo>,
    successText: (info: RepoInfo) => string
  ): Promise<RepoInfo | null> {
    if (mode.value !== 'local' || !repoInfo.value) {
      opsError.value = '写操作仅在已打开的本地真实仓库中可用（当前未打开仓库）。'
      return null
    }
    if (opsBusy.value) return null
    const repoPathStr = repoInfo.value.path
    opsBusy.value = true
    opsError.value = ''
    opsNotice.value = ''
    try {
      const info = await task(repoPathStr)
      if (mode.value === 'local' && sameRepoPath(repoPathStr, repoInfo.value?.path ?? '')) {
        // 先立即用返回值同步 refs/HEAD，再主动 performRefresh 同步工作区虚拟节点与拓扑
        repoInfo.value = info
        refs.value = info.refs
        await performRefresh(false)
        opsNotice.value = successText(info)
      }
      await refreshUndoStack()
      return info
    } catch (e) {
      opsError.value = formatIpcError(e)
      // 外部改动或锁释放后同步一次工作区状态
      void performRefresh(false)
      void refreshUndoStack()
      return null
    } finally {
      opsBusy.value = false
    }
  }

  async function refreshUndoStack() {
    if (mode.value !== 'local' || !repoInfo.value) {
      undoStack.value = []
      return
    }
    const path = repoInfo.value.path
    try {
      const list = await listUndoStack(path)
      if (mode.value === 'local' && repoInfo.value && sameRepoPath(path, repoInfo.value.path)) {
        undoStack.value = markRaw(list)
      }
    } catch {
      // 非关键：保留上次读到的栈视图
    }
  }

  async function runUndoLast(): Promise<RepoInfo | null> {
    if (mode.value !== 'local' || !repoInfo.value || opsBusy.value) return null
    const topLabel = undoStack.value[0]?.label || '上一步操作'
    opsBusy.value = true
    opsError.value = ''
    opsNotice.value = ''
    try {
      const info = await undoLast(repoInfo.value.path)
      if (mode.value === 'local') {
        await performRefresh(false)
        // M5：撤销提交后改动回到暂存区；只要 UNCOMMITTED 节点存在就重新拉取工作区列表与提交预览
        // （提交把工作区清空时选区会被刷新自愈清空，不能再以「选区是否为 UNCOMMITTED」作为条件）
        if (commits.value.some(c => c.sha === WORKTREE_SHA)) {
          await loadWorktreeChanges()
        }
        commitNotice.value = ''
        opsNotice.value = `已撤销：${topLabel}`
      }
      await refreshUndoStack()
      return info
    } catch (e) {
      opsError.value = formatIpcError(e)
      await refreshUndoStack()
      void performRefresh(false)
      return null
    } finally {
      opsBusy.value = false
    }
  }

  async function runCreateBranch(name: string, startPoint: string | null, checkout: boolean): Promise<RepoInfo | null> {
    const trimmedName = name.trim()
    return executeWriteOp(
      p => createBranch(p, trimmedName, startPoint?.trim() || null, checkout),
      info => checkout
        ? `已创建并切换到分支 ${trimmedName}`
        : `已基于 ${startPoint?.trim() || 'HEAD'} 创建分支 ${trimmedName}（当前 HEAD：${info.headBranch || '游离'}）`
    )
  }

  async function runSwitchBranch(name: string, detach = false): Promise<RepoInfo | null> {
    const trimmedName = name.trim()
    return executeWriteOp(
      p => switchBranch(p, trimmedName, detach),
      info => detach
        ? `已游离 HEAD 检出到 ${trimmedName}（只看代码，切回任意本地分支即可恢复）`
        : `已切换到分支 ${trimmedName}（HEAD ${info.headSha?.slice(0, 7) ?? ''}，可通过「撤销 ↩」切回）`
    )
  }

  async function runCreateTag(name: string, targetSha: string, message?: string): Promise<RepoInfo | null> {
    const trimmedName = name.trim()
    return executeWriteOp(
      p => createTag(p, trimmedName, targetSha.trim() || 'HEAD', message?.trim() || undefined),
      () => `已创建标签 ${trimmedName}`
    )
  }

  // ---------- M5 提交工作台（勾选暂存 → 预览 → 提交 → 可安全撤销） ----------

  /** 拉取文件级工作区状态；仅应在选中 UNCOMMITTED 节点或写操作之后调用 */
  async function loadWorktreeChanges(): Promise<void> {
    if (mode.value !== 'local' || !repoInfo.value) return
    const path = repoInfo.value.path
    const req = ++wtChangesSeq
    worktreeChangesLoading.value = true
    worktreeChangesError.value = ''
    try {
      const res = await fetchWorktreeChanges(path)
      if (req !== wtChangesSeq || mode.value !== 'local' || !repoInfo.value || !sameRepoPath(path, repoInfo.value.path)) return
      worktreeChanges.value = markRaw(res)
    } catch (e) {
      if (req !== wtChangesSeq) return
      worktreeChangesError.value = formatIpcError(e)
    } finally {
      if (req === wtChangesSeq) worktreeChangesLoading.value = false
    }
    if (req === wtChangesSeq && mode.value === 'local') void loadCommitPreview()
  }

  /** 本次提交预览：对已暂存集合取一次 get_worktree_diff(scope='staged') */
  async function loadCommitPreview(): Promise<void> {
    if (mode.value !== 'local' || !repoInfo.value) return
    const path = repoInfo.value.path
    const req = ++commitPreviewSeq
    commitPreviewLoading.value = true
    commitPreviewError.value = ''
    try {
      const d = await fetchWorktreeDiff(path, 'staged')
      if (req !== commitPreviewSeq || mode.value !== 'local' || !repoInfo.value || !sameRepoPath(path, repoInfo.value.path)) return
      commitPreview.value = markRaw(d)
    } catch (e) {
      if (req !== commitPreviewSeq) return
      commitPreview.value = null
      commitPreviewError.value = formatIpcError(e)
    } finally {
      if (req === commitPreviewSeq) commitPreviewLoading.value = false
    }
  }

  /** 用后端返回的 UpdateResult 覆盖本地列表与仓库信息（后端为唯一事实来源） */
  function applyUpdateResult(path: string, res: { info: RepoInfo; changes: WorktreeChanges }): boolean {
    if (mode.value !== 'local' || !repoInfo.value || !sameRepoPath(path, repoInfo.value.path)) return false
    repoInfo.value = res.info
    refs.value = res.info.refs
    worktreeChanges.value = markRaw(res.changes)
    wtChangesSeq++
    worktreeChangesLoading.value = false
    worktreeChangesError.value = ''
    return true
  }

  /** 单文件勾选/取消暂存：非乐观更新——只有后端成功返回后才用其 changes 覆盖本地状态 */
  async function toggleStage(targetPath: string): Promise<boolean> {
    if (mode.value !== 'local' || !repoInfo.value) return false
    if (opsBusy.value || commitBusy.value) return false
    const entry = (worktreeChanges.value?.entries ?? []).find(e => e.path === targetPath)
    if (!entry) return false
    const path = repoInfo.value.path
    const staging = !isStagedChange(entry)
    opsBusy.value = true
    commitError.value = ''
    try {
      const res = staging ? await stagePaths(path, [targetPath]) : await unstagePaths(path, [targetPath])
      if (!applyUpdateResult(path, res)) return true
      await performRefresh(false)
      void loadCommitPreview()
      await refreshUndoStack()
      return true
    } catch (e) {
      // 未做乐观翻转：失败时本地勾选态保持原样（即回到/停留在后端此前状态）
      commitError.value = formatIpcError(e)
      return false
    } finally {
      opsBusy.value = false
    }
  }

  async function runStageAllOp(stage: boolean): Promise<boolean> {
    if (mode.value !== 'local' || !repoInfo.value) return false
    if (opsBusy.value || commitBusy.value) return false
    const path = repoInfo.value.path
    opsBusy.value = true
    commitError.value = ''
    try {
      const res = stage ? await stageAllPaths(path) : await unstageAllPaths(path)
      if (!applyUpdateResult(path, res)) return true
      await performRefresh(false)
      void loadCommitPreview()
      await refreshUndoStack()
      return true
    } catch (e) {
      commitError.value = formatIpcError(e)
      return false
    } finally {
      opsBusy.value = false
    }
  }

  async function stageAll(): Promise<boolean> {
    return runStageAllOp(true)
  }

  async function unstageAll(): Promise<boolean> {
    return runStageAllOp(false)
  }

  /** 提交已暂存改动；失败保留草稿与暂存状态，成功清空输入并刷新星轨 / 撤销栈 */
  async function submitCommit(): Promise<CommitDone | null> {
    if (mode.value !== 'local' || !repoInfo.value) return null
    if (commitBusy.value || opsBusy.value) return null
    const rawMessage = commitMessage.value
    const invalid = validateCommitMessage(rawMessage)
    if (invalid) {
      commitError.value = invalid
      return null
    }
    if (stagedCount.value === 0) {
      commitError.value = '没有已暂存的改动，请先勾选要提交的文件。'
      return null
    }
    const path = repoInfo.value.path
    commitBusy.value = true
    commitError.value = ''
    commitNotice.value = ''
    try {
      const res = await commitWorktree(path, rawMessage)
      if (mode.value === 'local' && repoInfo.value && sameRepoPath(path, repoInfo.value.path)) {
        repoInfo.value = res.info
        refs.value = res.info.refs
        // 成功后清空输入与该仓库草稿
        commitMessage.value = ''
        commitDrafts.delete(repoDraftKey(path))
        const shortOid = res.oid.slice(0, 7)
        const noteText = res.note ? `（${res.note}）` : ''
        commitNotice.value = `已提交 ${shortOid} · ${res.subject}（${res.files} 个文件，+${res.insertions} −${res.deletions}）${noteText}`
        opsNotice.value = `已提交 ${shortOid} · ${res.subject}${noteText}`
        // 主动刷新（前缀增量路径前插新节点，选区仍为 UNCOMMITTED），并同步撤销栈与文件列表
        await performRefresh(false)
        await refreshUndoStack()
        await loadWorktreeChanges()
        void loadCommitPreview()
      }
      return res
    } catch (e) {
      // 失败：保留提交信息与暂存状态，仅在工作台内联报错（不触发刷新，避免选区跳变）
      commitError.value = formatIpcError(e)
      return null
    } finally {
      commitBusy.value = false
    }
  }

  // ---------- M4-A 分叉归因 ----------

  function clearDivergenceHighlight() {
    divReqSeq++
    divergenceASet.clear()
    divergenceBSet.clear()
    divergence.value = null
    divergenceError.value = ''
    divergenceLoading.value = false
    highlightVersion.value++
  }

  async function runDivergenceFor(
    aRev: string,
    bRev: string,
    aLabel?: string,
    bLabel?: string
  ): Promise<(DivergenceResult & { aLabel: string; bLabel: string }) | null> {
    if (mode.value !== 'local' || !repoInfo.value) return null
    if (isVirtualSha(aRev) || isVirtualSha(bRev)) return null
    if (aRev === bRev) {
      divergenceError.value = '两个选中点相同，不存在分叉；请选择不同分支或提交。'
      return null
    }
    const req = ++divReqSeq
    divergenceLoading.value = true
    divergenceError.value = ''
    const path = repoInfo.value.path
    try {
      const res = await analyzeDivergence(path, aRev, bRev)
      if (req !== divReqSeq || mode.value !== 'local') return null
      clearConflictHighlight()
      divergenceASet.clear()
      for (const s of res.aheadShas) divergenceASet.add(s)
      divergenceBSet.clear()
      for (const s of res.behindShas) divergenceBSet.add(s)
      const aLbl = aLabel || branchLabelForSha(res.aSha, aRev.slice(0, 7))
      const bLbl = bLabel || branchLabelForSha(res.bSha, bRev.slice(0, 7))
      divergence.value = { ...res, aLabel: aLbl, bLabel: bLbl }
      highlightVersion.value++
      return divergence.value
    } catch (e) {
      if (req === divReqSeq) divergenceError.value = formatIpcError(e)
      return null
    } finally {
      if (req === divReqSeq) divergenceLoading.value = false
    }
  }

  // ---------- M4-B 冲突行级归因 ----------

  function closeFileConflictAttribution() {
    fcReqSeq++
    terminateConflictWorker()
    fileConflictSides.value = null
    fileConflictAnalysis.value = null
    fileConflictLoading.value = false
    fileConflictError.value = ''
    fileConflictKey.value = ''
  }

  async function openFileConflictAttribution(item: PrecheckItem, file: string): Promise<boolean> {
    if (mode.value !== 'local' || !repoInfo.value) return false
    const req = ++fcReqSeq
    fileConflictLoading.value = true
    fileConflictError.value = ''
    fileConflictKey.value = item.key
    const path = repoInfo.value.path
    try {
      const sides = await getFileConflictSides(path, item.mergeBase ?? null, item.targetSha, item.sourceSha, file)
      if (req !== fcReqSeq || mode.value !== 'local') return false
      fileConflictSides.value = markRaw(sides)
      // 移到 Web Worker 异步分析，避免大补丁同步阻塞 UI 主线程
      const analysis = await runConflictAnalysisOffThread(sides, item.targetLabel, item.sourceLabel)
      if (req !== fcReqSeq || mode.value !== 'local') return false
      fileConflictAnalysis.value = markRaw(analysis)
      fileConflictSeqToken.value++
      return true
    } catch (e) {
      if (req === fcReqSeq) fileConflictError.value = formatIpcError(e)
      return false
    } finally {
      if (req === fcReqSeq) fileConflictLoading.value = false
    }
  }

  onScopeDispose(() => terminateConflictWorker())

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
    opsBusy, opsNotice, opsError, undoStack,
    worktreeChanges, worktreeChangesLoading, worktreeChangesError,
    commitMessage, commitBusy, commitNotice, commitError,
    commitPreview, commitPreviewLoading, commitPreviewError,
    stagedCount, recentSubjects,
    loadWorktreeChanges, loadCommitPreview, toggleStage, stageAll, unstageAll, submitCommit,
    highlightSourceSet, highlightTargetSet, highlightVersion, highlightLoadingKey, highlightMeta,
    conflictHighlightSummary, firstLoadedHighlightSha,
    divergence, divergenceLoading, divergenceError, divergenceASet, divergenceBSet,
    fileConflictSides, fileConflictAnalysis, fileConflictLoading, fileConflictError, fileConflictKey, fileConflictSeqToken,
    openRepo, loadMoreLocal, toggleSelect, selectSingle, clearSelection,
    switchOrientation, bump, takePendingShift,
    performRefresh, toggleLiveWatch, stopListening,
    setWorktreeScope, setCompareThreeDot, refreshSelectionDiffs,
    runMergePrecheck, runPrecheckSelected, runPrecheckBranches, removePrecheck, clearPrechecks,
    runCreateBranch, runSwitchBranch, runCreateTag, runUndoLast, refreshUndoStack,
    toggleConflictHighlight, clearConflictHighlight,
    runDivergenceFor, clearDivergenceHighlight, openFileConflictAttribution, closeFileConflictAttribution,
    loadDetail
  }
})
