import { defineStore } from 'pinia'
import { computed, markRaw, shallowRef, ref } from 'vue'
import type { CommitDetail, CompactCommit, RefInfo, RelationLink, RepoInfo } from '../core/types'
import {
  appendLayout,
  applyOffsets,
  computeMainChain,
  createLayoutState,
  type LayoutState,
  type Orientation
} from '../core/layout'
import { generateBenchmark } from '../core/benchmark'
import {
  fetchCommitDetail,
  fetchGraphPage,
  isTauriRuntime,
  openLocalRepository
} from '../services/git'

export const useGraphStore = defineStore('graph', () => {
  const mode = ref<'benchmark' | 'local'>('benchmark')
  const loading = ref(false)
  const loadingMore = ref(false)
  const errorMsg = ref('')

  // 大数据数组一律 shallowRef + markRaw，绕过 Vue 深代理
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

  // 性能指标（给压测 HUD 展示）
  const metrics = ref({ dataMs: 0, layoutMs: 0, lastPageMs: 0 })
  const version = ref(0)
  const resetToken = ref(0)

  const selectedCommit = computed(() => {
    if (selectedShas.value.length !== 1) return null
    const sha = selectedShas.value[0]
    return commitMap.get(sha) || null
  })

  const comparePair = computed(() => {
    if (selectedShas.value.length !== 2) return null
    return selectedShas.value
  })

  function bump() { version.value++ }

  function rebuildLayout(rawCommits: CompactCommit[], refList: RefInfo[], defBranch: string, keepCam: boolean) {
    const t0 = performance.now()
    const st = createLayoutState(refList, defBranch, orientation.value)
    appendLayout(st, rawCommits, refList, defBranch)
    computeMainChain(st, commitMap, defBranch, refList)
    applyOffsets(st, offsets)
    layout.value = markRaw(st)
    metrics.value.layoutMs = Math.round((performance.now() - t0) * 10) / 10
    void keepCam
    bump()
  }

  function toggleSelect(sha: string, additive = false) {
    const cur = selectedShas.value.slice()
    const i = cur.indexOf(sha)
    if (i !== -1) {
      cur.splice(i, 1)
    } else if (additive || cur.length < 2) {
      cur.push(sha)
    } else {
      // 未按住 Shift 点第三个节点：替换第一个选中项，保持双选对比顺手
      cur.splice(0, 1)
      cur.push(sha)
    }
    selectedShas.value = cur
    for (const s of cur) void loadDetail(s)
    syncLinks()
    bump()
  }

  function clearSelection() {
    selectedShas.value = []
    syncLinks()
    bump()
  }

  function syncLinks() {
    if (mode.value === 'benchmark') return
    if (selectedShas.value.length === 2) {
      const [a, b] = selectedShas.value
      links.value = [{ sourceSha: a, targetSha: b, label: '对比 1→2', status: 'reviewing' }]
    } else {
      links.value = []
    }
  }

  async function loadDetail(sha: string) {
    if (details.value[sha] || mode.value !== 'local' || !repoInfo.value) return
    detailLoading.value = true
    try {
      const d = await fetchCommitDetail(repoInfo.value.path, sha)
      details.value = { ...details.value, [sha]: d }
    } catch {
      // 某些初始提交或权限错误忽略
    } finally {
      detailLoading.value = false
    }
  }

  function loadBenchmark(count = 100000, keepExisting = false) {
    loading.value = true
    errorMsg.value = ''
    try {
      const t0 = performance.now()
      const ds = generateBenchmark(count)
      const t1 = performance.now()
      if (keepExisting && layout.value && mode.value === 'benchmark' && commits.value.length > 0) {
        // 增量追加验证：老节点位置完全不变，只为新切片分配泳道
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
    loading.value = true
    errorMsg.value = ''
    try {
      const [info, page] = await openLocalRepository(path)
      mode.value = 'local'
      repoInfo.value = info
      commits.value = markRaw(page.commits)
      commitMap.clear()
      for (const c of page.commits) commitMap.set(c.sha, c)
      refs.value = info.refs
      defaultBranch.value = info.defaultBranch
      nextCursor.value = page.nextCursor
      hasMore.value = page.hasMore
      links.value = []
      selectedShas.value = []
      details.value = {}
      offsets.clear()
      rebuildLayout(page.commits, info.refs, info.defaultBranch, false)
      totalLoaded.value = page.commits.length
      resetToken.value++
    } catch (e) {
      errorMsg.value = String(e)
    } finally {
      loading.value = false
    }
  }

  async function loadMoreLocal() {
    if (mode.value !== 'local' || !repoInfo.value || !hasMore.value || loadingMore.value || !layout.value) return
    loadingMore.value = true
    try {
      const t0 = performance.now()
      const page = await fetchGraphPage(repoInfo.value.path, nextCursor.value, 500)
      const newCommits = page.commits.filter(c => !commitMap.has(c.sha))
      commits.value = [...commits.value, ...newCommits]
      for (const c of newCommits) commitMap.set(c.sha, c)
      // 已有节点位置严格不变，仅追加新节点布局
      appendLayout(layout.value, newCommits, refs.value, defaultBranch.value)
      computeMainChain(layout.value, commitMap, defaultBranch.value, refs.value)
      nextCursor.value = page.nextCursor
      hasMore.value = page.hasMore
      totalLoaded.value = commits.value.length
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
    rebuildLayout(commits.value, refs.value, defaultBranch.value, false)
    resetToken.value++
  }

  // 首次获取 store 时同步生成默认 10 万星轨，保证画布挂载即有数据且不重复初始化
  loadBenchmark(100000)

  return {
    mode, loading, loadingMore, errorMsg,
    commits, commitMap, refs, defaultBranch, links, layout, offsets,
    orientation, selectedShas, hoverSha, details, detailLoading,
    repoInfo, nextCursor, hasMore, totalLoaded, metrics, version, resetToken,
    selectedCommit, comparePair,
    loadBenchmark, openRepo, loadMoreLocal, toggleSelect, clearSelection,
    switchOrientation, bump
  }
})
