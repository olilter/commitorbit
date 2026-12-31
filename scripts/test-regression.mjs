// 报告回归测试：打包真实 Pinia store（仅 Mock services/git IPC 层），验证：
// - P2-4：取消选择到空选区、双虚拟节点早退、Stash 消失时，过期慢 IPC Diff 响应不得回填覆盖
// - P2-5：外部纯前缀新增（addedIsPrefix=true）增量前插并按 freshAdded.length 偏移游标；loadMoreLocal 自动跳过全重复空页且保持拓扑
// - NEW-1：单次刷新新增 >2000（2500 / 3000）触发 addedTruncated 时，nextCursor 非空/null 下均不丢提交且拓扑 0 违例
// - NEW-2：Diff / 对比 Diff 加载中 clearSelection() 立即复位 loading，且旧请求 resolve 后不回填、不卡死
// - NEW-3：loadMoreLocal parentAlreadyLoaded 兜底重建后新提交排在父节点之前，拓扑 0 违例
// - NEW-4：非截断但非前缀新增（addedIsPrefix=false）与旧历史交错时走一致前缀 headPage 替换，旧/新提交零丢失且不额外重取 Diff
// - R4-1/R4-2/R4-3：5 万已加载 + 1 纯前缀新增走增量快路径（不丢最旧提交、选区保留、游标 +1、小载荷、不重取 Diff）
// - 分支来回切换布局：切到旧祖先分支再切回 main（defaultBranch 变化触发带 hints 重建），线性链不形成斜阶梯且切回恢复单线
import { build } from 'esbuild'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = resolve(import.meta.dirname, '..')
const tmp = mkdtempSync(join(tmpdir(), 'co-store-test-'))
const outFile = join(tmp, 'store-bundle.mjs')

const GIT_EXPORTS = [
  'analyzeDivergence', 'commitWorktree', 'compareCommits', 'createBranch', 'createTag', 'fetchCommitDetail',
  'fetchCommitDiff', 'fetchGraphPage', 'fetchStashDiff', 'fetchWorktreeChanges', 'fetchWorktreeDiff',
  'fetchWorktreeOverview', 'findConflictCommits', 'getFileConflictSides', 'listUndoStack', 'openLocalRepository',
  'previewMerge', 'refreshRepository', 'stageAllPaths', 'stagePaths', 'stopRepositoryWatch', 'switchBranch',
  'undoLast', 'unstageAllPaths', 'unstagePaths'
]

const mockGitSource = `
export const isTauriRuntime = () => true
export const formatIpcError = (e) => (e && e.message) || String(e)
export const listenRepoChanged = async () => () => {}
${GIT_EXPORTS.map(name => `export const ${name} = (...a) => globalThis.__git[${JSON.stringify(name)}](...a)`).join('\n')}
`

await build({
  stdin: {
    contents: `
import { createPinia, setActivePinia } from 'pinia'
export function makeStore() {
  setActivePinia(createPinia())
  return import('./src/stores/graph.ts').then(m => m.useGraphStore())
}
`,
    resolveDir: root,
    loader: 'ts'
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outfile: outFile,
  logLevel: 'warning',
  plugins: [{
    name: 'mock-services-git',
    setup(b) {
      b.onResolve({ filter: /services[\\/]git$/ }, () => ({ path: 'mock-git', namespace: 'mock-git' }))
      b.onLoad({ filter: /.*/, namespace: 'mock-git' }, () => ({ contents: mockGitSource, loader: 'ts' }))
    }
  }]
})

function assert(cond, msg) {
  if (!cond) {
    console.error('ASSERT FAILED:', msg)
    process.exit(1)
  }
}

const shaOf = (i) => i.toString(16).padStart(40, '0')
const mkCommit = (i, parentIdx) => ({
  sha: shaOf(i),
  parents: parentIdx == null ? [] : [shaOf(parentIdx)],
  author: 't',
  time: 1700000000 - i * 10,
  subject: `commit ${i}`
})
const emptyDiff = (label) => ({
  files: [], totalFiles: 0, additions: 0, deletions: 0, truncated: false,
  baseLabel: 'base', headLabel: label, mergeBase: null, untrackedFiles: []
})
const mkRepoInfo = (headSha, stashes = []) => ({
  path: 'E:/mock-repo', gitDir: 'E:/mock-repo/.git', headSha, headBranch: 'main',
  defaultBranch: 'main', refs: [{ name: 'main', fullName: 'refs/heads/main', sha: headSha, kind: 'branch', isHead: true }],
  stashes
})

// ===================== 用例组 1：P2-4 异步 Diff 竞态 =====================
{
  const pending = new Map()
  const stashPending = []
  const c0 = mkCommit(0, 1), c1 = mkCommit(1, 2)
  globalThis.__git = {
    openLocalRepository: async () => [mkRepoInfo(c0.sha), { commits: [c0, c1], nextCursor: '2', hasMore: true }],
    fetchWorktreeOverview: async () => ({ hasChanges: false, staged: 0, unstaged: 0, untracked: 0, untrackedPaths: [] }),
    fetchCommitDiff: (_p, sha) => new Promise(res => pending.set(sha, res)),
    fetchStashDiff: (_p, oid) => new Promise(res => stashPending.push({ oid, res })),
    fetchCommitDetail: async () => ({ sha: c0.sha, parents: [], author: '', email: '', time: 1, message: 'm', files: [] }),
    stopRepositoryWatch: async () => {},
    listenRepoChanged: async () => () => {},
    listUndoStack: async () => [],
    refreshRepository: async () => { throw new Error('not expected') }
  }
  globalThis.__git.openLocalRepository = async () => [
    mkRepoInfo(c0.sha, [{ index: 0, selector: 'stash@{0}', virtualSha: 'STASH-abc123def456', oid: 'ab'.repeat(20), baseSha: c0.sha, message: 's1', time: 1 }]),
    { commits: [c0, c1], nextCursor: null, hasMore: false }
  ]

  const { makeStore } = await import(pathToFileURL(outFile).href)
  const store = await makeStore()
  await store.openRepo('E:/mock-repo')

  // 1a. 单选 c0 后点击取消选择（空选区分支）：过期响应不得覆盖 activeDiff
  store.selectSingle(c0.sha)
  assert(pending.has(c0.sha), 'case1a selectSingle 应立即发起 Diff 请求')
  store.toggleSelect(c0.sha) // 取消选择 -> selectedShas = []
  assert(store.selectedShas.length === 0, 'case1a 已取消选择')
  pending.get(c0.sha)({ ...emptyDiff('STALE-1') })
  await new Promise(r => setTimeout(r, 30))
  assert(store.activeDiff === null, `case1a 过期 Diff 响应不得回填，实际 headLabel=${store.activeDiff?.headLabel}`)

  // 1b. 单选 c1 未加载完时再选 UNCOMMITTED 触发双虚拟/含虚拟早退：过期响应不得回填
  store.selectSingle(c1.sha)
  assert(pending.has(c1.sha), 'case1b c1 Diff 已发起')
  store.toggleSelect('UNCOMMITTED', true)
  assert(store.selectedShas.length === 2 && store.selectedShas[1] === 'UNCOMMITTED', 'case1b 已选 [c1, UNCOMMITTED]')
  pending.get(c1.sha)({ ...emptyDiff('STALE-2') })
  await new Promise(r => setTimeout(r, 30))
  assert(store.activeDiff === null, `case1b 双虚拟早退后过期 Diff 不得回填，实际 ${store.activeDiff?.headLabel}`)
  store.clearSelection()

  // 1c. 单选 Stash 后外部 stash 消失并刷新选区：清 activeDiff 且旧慢响应失效
  const stSha = store.stashes[0].virtualSha
  store.selectSingle(stSha)
  assert(stashPending.length === 1, 'case1c 已发起 Stash Diff 请求')
  store.repoInfo = { ...store.repoInfo, stashes: [] }
  await store.refreshSelectionDiffs()
  stashPending[0].res({ ...emptyDiff('STALE-STASH') })
  await new Promise(r => setTimeout(r, 30))
  assert(store.activeDiff === null, 'case1c Stash 消失后 activeDiff 必须保持 null')
  assert(!!store.activeDiffError, 'case1c Stash 消失时应给出明确提示')

  // 1d. 对照组：正常最新选区的 Diff 仍能正常回填
  store.selectSingle(c0.sha)
  pending.get(c0.sha)({ ...emptyDiff('FRESH') })
  await new Promise(r => setTimeout(r, 20))
  assert(store.activeDiff?.headLabel === 'FRESH', 'case1d 最新请求的 Diff 必须正常生效')
}

// ===================== 用例组 2：P2-5 / R4-1 纯前缀增量前插游标偏移 + 空页连续拉取 =====================
{
  // 初始后端 order：0..10399 共 10,400 个提交；初始加载前 400 条
  const oldOrder = Array.from({ length: 10400 }, (_, i) => mkCommit(i, i + 1 < 10400 ? i + 1 : null))
  const loaded0 = oldOrder.slice(0, 400)
  // 外部新增 1000 个新分支提交，全部位于新 order 头部（纯前缀，未与旧提交交错）
  const fresh1000 = Array.from({ length: 1000 }, (_, k) => {
    const idx = 10500 + k
    return mkCommit(idx, k === 0 ? 50 : idx + 1)
  })
  // 新后端 order：fresh1000 在前（0..999），其后为 oldOrder（1000..11399），总长 11,400
  const fullOrder = [...fresh1000, ...oldOrder]
  const loadedSetBefore = new Set(loaded0.map(c => c.sha))

  globalThis.__git = {
    openLocalRepository: async () => [mkRepoInfo(loaded0[0].sha), { commits: loaded0, nextCursor: '400', hasMore: true }],
    fetchWorktreeOverview: async () => ({ hasChanges: false, staged: 0, unstaged: 0, untracked: 0, untrackedPaths: [] }),
    stopRepositoryWatch: async () => {},
    listUndoStack: async () => [],
    refreshRepository: async () => {
      // R4-1：前缀新增时后端只下发轻量 headPage（非 1100+ 条一致大切片），前端走增量前插而非替换
      const headLimit = 400
      return {
        info: mkRepoInfo(fresh1000[0].sha),
        added: fresh1000,
        addedTotal: fresh1000.length,
        addedIsPrefix: true,
        headPage: { commits: fullOrder.slice(0, headLimit), nextCursor: String(headLimit), hasMore: true },
        totalCount: fullOrder.length,
        historyRewritten: false,
        addedTruncated: false
      }
    }
  }
  const { makeStore } = await import(pathToFileURL(outFile).href + '?v=2')
  const store = await makeStore()
  await store.openRepo('E:/mock-repo')
  assert(store.nextCursor === '400' && store.totalLoaded === 400, '前置：初始加载 400，游标 400')

  await store.performRefresh(false)
  assert(store.totalLoaded === 1400, `前缀增量前插后已加载应为 1400（而非 headPage 的 400），实际 ${store.totalLoaded}`)
  assert(store.nextCursor === '1400', `前插 1000 后游标应由 400 偏移到 1400，实际 ${store.nextCursor}`)

  // 正常后端分页 mock：按 fullOrder 切片返回
  let customFetch = null
  globalThis.__git.fetchGraphPage = async (_p, cursor, limit) => {
    if (customFetch) return customFetch(cursor, limit)
    const start = Number(cursor)
    const slice = fullOrder.slice(start, start + limit)
    return { commits: slice, nextCursor: String(start + slice.length), hasMore: start + slice.length < fullOrder.length }
  }

  const beforePageShas = new Set(store.commits.filter(c => !c.virtual).map(c => c.sha))
  void loadedSetBefore
  await store.loadMoreLocal()
  const addedAfterFirst = store.commits.filter(c => !c.virtual).length - 1400
  assert(addedAfterFirst === 500, `游标修正后首次翻页应立即拿到 500 条新提交，实际 ${addedAfterFirst}`)
  assert(store.nextCursor === '1900', `游标应推进到 1900，实际 ${store.nextCursor}`)

  // 拓扑不变量检查：所有已加载父子关系，父下标必须大于子下标
  const idxOf = store.layout.bySha
  let topoViolations = 0
  for (let i = 0; i < store.layout.count; i++) {
    const n = store.layout.nodes[i]
    for (const p of (store.commitMap.get(n.sha)?.parents || [])) {
      const pi = idxOf.get(p)
      if (pi !== undefined && pi <= i) topoViolations++
    }
  }
  assert(topoViolations === 0, `翻页后拓扑违例必须为 0，实际 ${topoViolations}`)

  // 模拟游标落在已加载区间导致首页全重复：loadMoreLocal 应自动连续拉下一页拿到新提交
  const loadedNow = new Set(store.commits.filter(c => !c.virtual).map(c => c.sha))
  let fetchCalls = 0
  customFetch = async (cursor, limit) => {
    fetchCalls++
    if (cursor === '1900') {
      // 返回 500 条全部已加载的旧提交
      const dup = oldOrder.slice(0, limit)
      return { commits: dup, nextCursor: '2400', hasMore: true }
    }
    const start = Number(cursor)
    const slice = fullOrder.slice(start, start + limit)
    return { commits: slice, nextCursor: String(start + slice.length), hasMore: start + slice.length < fullOrder.length }
  }
  await store.loadMoreLocal()
  assert(fetchCalls >= 2, `遇到全重复空页应自动继续拉取，实际请求次数 ${fetchCalls}`)
  const afterEmptyGuard = store.commits.filter(c => !c.virtual).length
  const newlyAddedNow = [...store.commitMap.keys()].length
  void loadedNow; void newlyAddedNow; void beforePageShas
  assert(afterEmptyGuard > 1900, `空页连续拉取后应加载到超过 1900 个提交，实际 ${afterEmptyGuard}`)
}

// 统计当前真实布局中的拓扑违例（父下标 <= 子下标 记为违例）
function countLayoutTopoViolations(store) {
  const idxOf = store.layout.bySha
  let topoViolations = 0
  for (let i = 0; i < store.layout.count; i++) {
    const n = store.layout.nodes[i]
    for (const p of (store.commitMap.get(n.sha)?.parents || [])) {
      const pi = idxOf.get(p)
      if (pi !== undefined && pi <= i) topoViolations++
    }
  }
  return topoViolations
}

// ===================== 用例组 3：NEW-1 刷新新增 >2000 截断一致切片合同 =====================
{
  const cases = [
    { freshN: 2500, oldLen: 5000, loadedCount: 400, cursorNull: false },
    { freshN: 3000, oldLen: 5000, loadedCount: 400, cursorNull: false },
    { freshN: 2500, oldLen: 300, loadedCount: 300, cursorNull: true },
    { freshN: 3000, oldLen: 300, loadedCount: 300, cursorNull: true }
  ]
  const { makeStore } = await import(pathToFileURL(outFile).href + '?v=3')

  for (let ci = 0; ci < cases.length; ci++) {
    const { freshN, oldLen, loadedCount, cursorNull } = cases[ci]
    const tag = `case3-${freshN}-${cursorNull ? 'cursorNull' : 'cursorOffset'}-${ci}`
    const oldOrder = Array.from({ length: oldLen }, (_, i) => mkCommit(i, i + 1 < oldLen ? i + 1 : null))
    const loaded0 = oldOrder.slice(0, loadedCount)
    // 分支链：fresh[0] 为链顶（最新子提交），fresh[k] 的父为 fresh[k+1]，链尾父为 oldOrder[0]（已加载旧提交）
    const fresh = Array.from({ length: freshN }, (_, k) => ({
      sha: shaOf(100000 + k),
      parents: [k + 1 < freshN ? shaOf(100000 + k + 1) : oldOrder[0].sha],
      author: 't',
      time: 2000000000 - k * 5,
      subject: `fresh ${k}`
    }))
    const fullOrder = [...fresh, ...oldOrder]
    const expectedHeadLimit = Math.min(50000, Math.max(400, loadedCount + freshN))

    globalThis.__git = {
      openLocalRepository: async () => [mkRepoInfo(loaded0[0].sha), {
        commits: loaded0,
        nextCursor: cursorNull ? null : String(loadedCount),
        hasMore: !cursorNull
      }],
      fetchWorktreeOverview: async () => ({ hasChanges: false, staged: 0, unstaged: 0, untracked: 0, untrackedPaths: [], truncated: false }),
      stopRepositoryWatch: async () => {},
      listUndoStack: async () => [],
      refreshRepository: async (_p, loadedShas) => {
        const headLimit = Math.min(50000, Math.max(400, loadedShas.length + freshN))
        const pageCommits = fullOrder.slice(0, headLimit)
        const hasMore = headLimit < fullOrder.length
        return {
          info: mkRepoInfo(fresh[0].sha),
          added: fresh.slice(0, 2000),
          addedTotal: freshN,
          headPage: {
            commits: pageCommits,
            nextCursor: hasMore ? String(headLimit) : null,
            hasMore
          },
          totalCount: fullOrder.length,
          historyRewritten: false,
          addedTruncated: true,
          addedIsPrefix: false
        }
      },
      fetchGraphPage: async (_p, cursor, limit) => {
        const start = Number(cursor)
        const slice = fullOrder.slice(start, start + limit)
        return {
          commits: slice,
          nextCursor: start + slice.length < fullOrder.length ? String(start + slice.length) : null,
          hasMore: start + slice.length < fullOrder.length
        }
      },
      fetchCommitDiff: async () => emptyDiff('ok'),
      compareCommits: async () => emptyDiff('cmp'),
      analyzeDivergence: async () => { throw new Error('not expected in group 3') }
    }

    const store = await makeStore()
    await store.openRepo('E:/mock-repo')
    await store.performRefresh(false)

    assert(store.totalLoaded === expectedHeadLimit, `${tag} 刷新后 totalLoaded 应等于一致切片长度 ${expectedHeadLimit}，实际 ${store.totalLoaded}`)
    assert(store.nextCursor === (expectedHeadLimit < fullOrder.length ? String(expectedHeadLimit) : null), `${tag} nextCursor 必须直接采用 headPage.nextCursor，实际 ${store.nextCursor}`)
    assert(countLayoutTopoViolations(store) === 0, `${tag} 刷新重建后拓扑违例必须为 0`)

    let guard = 0
    while (store.hasMore && guard++ < 200) {
      await store.loadMoreLocal()
    }
    assert(!store.hasMore, `${tag} 连续翻页后 hasMore 应收敛为 false（guard=${guard}）`)

    const realShas = store.commits.filter(c => !c.virtual).map(c => c.sha)
    const realSet = new Set(realShas)
    assert(realShas.length === realSet.size, `${tag} 已加载真实提交不得重复`)
    assert(realShas.length === fullOrder.length, `${tag} 最终应加载全部 ${fullOrder.length} 条提交，实际 ${realShas.length}`)
    const missingFreshCount = fresh.filter(c => !realSet.has(c.sha)).length
    assert(missingFreshCount === 0, `${tag} 缺失新提交数必须为 0，实际 missingFreshCount=${missingFreshCount}`)
    assert(countLayoutTopoViolations(store) === 0, `${tag} 全部翻页完成后拓扑违例必须为 0`)
  }
}

// ===================== 用例组 4：NEW-2 clearSelection 立即复位 Diff / Compare loading =====================
{
  const pendingDiff = new Map()
  let pendingCompare = null
  const c0 = mkCommit(0, 1), c1 = mkCommit(1, 2), c2 = mkCommit(2, null)
  globalThis.__git = {
    openLocalRepository: async () => [mkRepoInfo(c0.sha), { commits: [c0, c1, c2], nextCursor: null, hasMore: false }],
    fetchWorktreeOverview: async () => ({ hasChanges: false, staged: 0, unstaged: 0, untracked: 0, untrackedPaths: [] }),
    fetchCommitDiff: (_p, sha) => new Promise(res => pendingDiff.set(sha, res)),
    compareCommits: () => new Promise(res => { pendingCompare = res }),
    analyzeDivergence: async () => { throw new Error('skip divergence in group 4') },
    fetchCommitDetail: async () => ({ sha: c0.sha, parents: [], author: '', email: '', time: 1, message: 'm', files: [] }),
    stopRepositoryWatch: async () => {},
    listUndoStack: async () => []
  }
  const { makeStore } = await import(pathToFileURL(outFile).href + '?v=4')
  const store = await makeStore()
  await store.openRepo('E:/mock-repo')

  // 4a. 单提交 Diff 加载中清空选区
  store.selectSingle(c0.sha)
  assert(store.activeDiffLoading === true, 'case4a selectSingle 后 activeDiffLoading 应为 true')
  store.clearSelection()
  assert(store.activeDiffLoading === false, 'case4a clearSelection 后 activeDiffLoading 必须立即为 false')
  pendingDiff.get(c0.sha)({ ...emptyDiff('STALE-AFTER-CLEAR') })
  await new Promise(r => setTimeout(r, 20))
  assert(store.activeDiffLoading === false && store.activeDiff === null, 'case4a 旧请求完成后不得回填或改变 loading')

  // 4b. 双提交对比 Diff 加载中清空选区
  store.toggleSelect(c0.sha)
  store.toggleSelect(c1.sha)
  assert(store.compareDiffLoading === true, 'case4b 双选后 compareDiffLoading 应为 true')
  store.clearSelection()
  assert(store.compareDiffLoading === false && store.activeDiffLoading === false, 'case4b clearSelection 后两个 loading 都必须为 false')
  pendingCompare({ ...emptyDiff('STALE-CMP') })
  await new Promise(r => setTimeout(r, 20))
  assert(store.compareDiffLoading === false && store.compareDiff === null, 'case4b 旧对比请求完成后不得回填')

  // 4c. 清空后重新选中，新 Diff 仍能正常加载并复位 loading（确保没有卡死在后续选区）
  store.selectSingle(c2.sha)
  assert(store.activeDiffLoading === true, 'case4c 重新选中后应进入加载态')
  pendingDiff.get(c2.sha)({ ...emptyDiff('FRESH-AFTER-CLEAR') })
  await new Promise(r => setTimeout(r, 20))
  assert(store.activeDiffLoading === false && store.activeDiff?.headLabel === 'FRESH-AFTER-CLEAR', 'case4c 新请求正常回填并结束加载')
}

// ===================== 用例组 5：NEW-3 loadMoreLocal parentAlreadyLoaded 兜底拓扑 =====================
{
  // 旧链 600 条已加载 400 条；游标页返回一个父为已加载 oldOrder[100] 的新提交 C（及其子提交 C2）
  const oldOrder = Array.from({ length: 600 }, (_, i) => mkCommit(i, i + 1 < 600 ? i + 1 : null))
  const loaded0 = oldOrder.slice(0, 400)
  const cNewSha = shaOf(9000)
  const cChildSha = shaOf(9001)
  const cNew = { sha: cNewSha, parents: [oldOrder[100].sha], author: 't', time: 1900000001, subject: 'branch child of old100' }
  const cChild = { sha: cChildSha, parents: [cNewSha], author: 't', time: 1900000002, subject: 'child of cNew' }
  const pageCommits = [cChild, cNew] // 后端按子先父后返回

  globalThis.__git = {
    openLocalRepository: async () => [mkRepoInfo(loaded0[0].sha), { commits: loaded0, nextCursor: '400', hasMore: true }],
    fetchWorktreeOverview: async () => ({ hasChanges: false, staged: 0, unstaged: 0, untracked: 0, untrackedPaths: [] }),
    stopRepositoryWatch: async () => {},
    listUndoStack: async () => [],
    fetchGraphPage: async (_p, cursor, limit) => {
      assert(cursor === '400', `case5 游标应为 400，实际 ${cursor}`)
      return { commits: pageCommits, nextCursor: '401', hasMore: false }
    }
  }
  const { makeStore } = await import(pathToFileURL(outFile).href + '?v=5')
  const store = await makeStore()
  await store.openRepo('E:/mock-repo')
  await store.loadMoreLocal()

  assert(store.commitMap.has(cNewSha) && store.commitMap.has(cChildSha), 'case5 新提交与其子提交都应被加载')
  const childIdx = store.layout.bySha.get(cNewSha)
  const parentIdx = store.layout.bySha.get(oldOrder[100].sha)
  assert(childIdx < parentIdx, `case5 子提交下标(${childIdx})必须小于父提交下标(${parentIdx})`)
  assert(countLayoutTopoViolations(store) === 0, `case5 兜底重建后拓扑违例必须为 0，实际 ${countLayoutTopoViolations(store)}`)
}

// ===================== 用例组 6：NEW-4 非截断新增与旧历史交错一致切片（addedTotal <= 2000） =====================
{
  const cases = [
    { freshN: 300, oldLen: 5000, loadedCount: 400, cursorNull: false },
    { freshN: 300, oldLen: 300, loadedCount: 300, cursorNull: true }
  ]
  const { makeStore } = await import(pathToFileURL(outFile).href + '?v=6')

  for (let ci = 0; ci < cases.length; ci++) {
    const { freshN, oldLen, loadedCount, cursorNull } = cases[ci]
    const tag = `case6-new4-nontrunc-interleaved-${ci}`
    const oldOrder = Array.from({ length: oldLen }, (_, i) => mkCommit(i, i + 1 < oldLen ? i + 1 : null))
    const loaded0 = oldOrder.slice(0, loadedCount)
    const parentBaseIdx = Math.min(loadedCount + 50, oldLen - 1)
    const fresh = Array.from({ length: freshN }, (_, k) => ({
      sha: shaOf(100000 + k),
      parents: [k + 1 < freshN ? shaOf(100000 + k + 1) : oldOrder[parentBaseIdx].sha],
      author: 't',
      time: 1700000000 - loadedCount * 10 + k * 3,
      subject: `fresh interleaved ${k}`
    }))

    // 将 fresh 按「子先父后」的相对顺序均匀插入 oldOrder[0..parentBaseIdx-1] 区间，
    // 使新提交与未加载旧提交真实交错，且全序严格满足父下标 > 子下标
    const fullOrder = []
    let fi = 0
    for (let oi = 0; oi < oldLen; oi++) {
      if (oi < parentBaseIdx) {
        const targetFresh = Math.floor(((oi + 1) * freshN) / (parentBaseIdx + 1))
        while (fi < targetFresh) fullOrder.push(fresh[fi++])
      } else if (oi === parentBaseIdx) {
        while (fi < freshN) fullOrder.push(fresh[fi++])
      }
      fullOrder.push(oldOrder[oi])
    }

    let diffFetchCalls = 0
    globalThis.__git = {
      openLocalRepository: async () => [mkRepoInfo(loaded0[0].sha), {
        commits: loaded0,
        nextCursor: cursorNull ? null : String(loadedCount),
        hasMore: !cursorNull
      }],
      fetchWorktreeOverview: async () => ({ hasChanges: false, staged: 0, unstaged: 0, untracked: 0, untrackedPaths: [], truncated: false }),
      stopRepositoryWatch: async () => {},
      listUndoStack: async () => [],
      fetchCommitDetail: async (sha) => ({ sha, parents: [], author: '', email: '', time: 1, message: 'm', files: [] }),
      fetchCommitDiff: async (_p, sha) => { diffFetchCalls++; return emptyDiff(sha) },
      compareCommits: async () => emptyDiff('cmp'),
      analyzeDivergence: async () => { throw new Error('not expected in group 6') },
      refreshRepository: async (_p, loadedShas) => {
        const headLimit = Math.min(50000, Math.max(400, loadedShas.length + freshN))
        const pageCommits = fullOrder.slice(0, headLimit)
        const hasMore = headLimit < fullOrder.length
        return {
          info: mkRepoInfo(fresh[0].sha),
          added: fresh.slice(0, 2000),
          addedTotal: freshN,
          addedIsPrefix: false,
          headPage: {
            commits: pageCommits,
            nextCursor: hasMore ? String(headLimit) : null,
            hasMore
          },
          totalCount: fullOrder.length,
          historyRewritten: false,
          addedTruncated: false
        }
      },
      fetchGraphPage: async (_p, cursor, limit) => {
        const start = Number(cursor)
        const slice = fullOrder.slice(start, start + limit)
        return {
          commits: slice,
          nextCursor: start + slice.length < fullOrder.length ? String(start + slice.length) : null,
          hasMore: start + slice.length < fullOrder.length
        }
      }
    }

    const store = await makeStore()
    await store.openRepo('E:/mock-repo')
    store.selectSingle(oldOrder[10].sha)
    await new Promise(r => setTimeout(r, 30))
    const diffCallsBeforeRefresh = diffFetchCalls
    await store.performRefresh(false)
    await new Promise(r => setTimeout(r, 30))

    // R4-2：非前缀整体替换后选区未变，不应额外重取普通提交 Diff
    assert(diffFetchCalls === diffCallsBeforeRefresh, `${tag} 选区未变时刷新不应重取 Diff（R4-2），刷新前 ${diffCallsBeforeRefresh} 次、刷新后 ${diffFetchCalls} 次`)

    // 刷新后必须与后端一致前缀切片完全一致（而不是 [freshAdded, ...realOld] 拼装），且保留仍在切片内的选区
    const expectedHeadLimit = Math.min(50000, Math.max(400, loadedCount + freshN))
    assert(store.totalLoaded === expectedHeadLimit, `${tag} 刷新后 totalLoaded 应等于一致切片长度 ${expectedHeadLimit}，实际 ${store.totalLoaded}`)
    assert(store.nextCursor === (expectedHeadLimit < fullOrder.length ? String(expectedHeadLimit) : null), `${tag} nextCursor 必须采用 headPage.nextCursor，实际 ${store.nextCursor}`)
    const headSliceSet = new Set(fullOrder.slice(0, expectedHeadLimit).map(c => c.sha))
    const afterRefreshShas = store.commits.filter(c => !c.virtual).map(c => c.sha)
    assert(afterRefreshShas.every(s => headSliceSet.has(s)), `${tag} 刷新后已加载集合必须等于后端 headPage 前缀集合`)
    assert(store.selectedShas.includes(oldOrder[10].sha), `${tag} 一致切片内的旧提交选区应保留`)
    assert(countLayoutTopoViolations(store) === 0, `${tag} 刷新重建后拓扑违例必须为 0`)

    let guard = 0
    while (store.hasMore && guard++ < 200) {
      await store.loadMoreLocal()
    }
    assert(!store.hasMore, `${tag} 连续翻页后 hasMore 应收敛为 false（guard=${guard}）`)

    const realShas = store.commits.filter(c => !c.virtual).map(c => c.sha)
    const realSet = new Set(realShas)
    const missingOld = oldOrder.filter(c => !realSet.has(c.sha)).length
    const missingFresh = fresh.filter(c => !realSet.has(c.sha)).length
    assert(realShas.length === realSet.size, `${tag} 已加载真实提交不得重复`)
    assert(missingOld === 0, `${tag} 缺失旧提交数必须为 0，实际 missingOld=${missingOld}`)
    assert(missingFresh === 0, `${tag} 缺失新提交数必须为 0，实际 missingFresh=${missingFresh}`)
    assert(realShas.length === fullOrder.length, `${tag} totalLoaded 应等于 totalCount=${fullOrder.length}，实际 ${realShas.length}`)
    assert(countLayoutTopoViolations(store) === 0, `${tag} 全部翻页完成后拓扑违例必须为 0`)
  }
}

// ===================== 用例组 7：R4-1 / R4-2 / R4-3 5 万已加载纯前缀快路径 =====================
{
  const cases = [
    { oldLen: 50200, loadedCount: 50000, cursorNull: false },
    { oldLen: 50000, loadedCount: 50000, cursorNull: true }
  ]
  const { makeStore } = await import(pathToFileURL(outFile).href + '?v=7')

  for (let ci = 0; ci < cases.length; ci++) {
    const { oldLen, loadedCount, cursorNull } = cases[ci]
    const tag = `case7-r4-prefix-fastpath-${ci}`
    const oldOrder = Array.from({ length: oldLen }, (_, i) => mkCommit(i, i + 1 < oldLen ? i + 1 : null))
    const loaded0 = oldOrder.slice(0, loadedCount)
    const fresh1 = {
      sha: shaOf(900000 + ci),
      parents: [oldOrder[0].sha],
      author: 't',
      time: 1900000000,
      subject: 'fresh tip commit'
    }
    const fullOrder = [fresh1, ...oldOrder]

    let diffFetchCalls = 0
    let lastPayloadBytes = 0
    let lastHeadPageLen = 0
    const requestedCursors = []
    globalThis.__git = {
      openLocalRepository: async () => [mkRepoInfo(oldOrder[0].sha), {
        commits: loaded0,
        nextCursor: cursorNull ? null : String(loadedCount),
        hasMore: !cursorNull
      }],
      fetchWorktreeOverview: async () => ({ hasChanges: false, staged: 0, unstaged: 0, untracked: 0, untrackedPaths: [], truncated: false }),
      stopRepositoryWatch: async () => {},
      listUndoStack: async () => [],
      fetchCommitDetail: async (sha) => ({ sha, parents: [], author: '', email: '', time: 1, message: 'm', files: [] }),
      fetchCommitDiff: async (_p, sha) => { diffFetchCalls++; return emptyDiff(sha) },
      compareCommits: async () => emptyDiff('cmp'),
      analyzeDivergence: async () => { throw new Error('not expected in group 7') },
      refreshRepository: async () => {
        // 与后端 R4-1 行为一致：addedIsPrefix=true 时 headPage 封顶 2000，不再下发 5 万条大切片
        const headCommits = fullOrder.slice(0, 2000)
        const payload = {
          info: mkRepoInfo(fresh1.sha),
          added: [fresh1],
          addedTotal: 1,
          addedIsPrefix: true,
          headPage: {
            commits: headCommits,
            nextCursor: '2000',
            hasMore: true
          },
          totalCount: fullOrder.length,
          historyRewritten: false,
          addedTruncated: false
        }
        lastPayloadBytes = Buffer.byteLength(JSON.stringify(payload))
        lastHeadPageLen = headCommits.length
        return payload
      },
      fetchGraphPage: async (_p, cursor, limit) => {
        requestedCursors.push(cursor)
        const start = Number(cursor)
        const slice = fullOrder.slice(start, start + limit)
        return {
          commits: slice,
          nextCursor: start + slice.length < fullOrder.length ? String(start + slice.length) : null,
          hasMore: start + slice.length < fullOrder.length
        }
      }
    }

    const store = await makeStore()
    await store.openRepo('E:/mock-repo')
    const oldestLoadedSha = loaded0[loadedCount - 1].sha
    store.selectSingle(oldestLoadedSha)
    await new Promise(r => setTimeout(r, 30))
    const diffCallsBefore = diffFetchCalls

    // 模拟 liveWatch 自动触发的刷新（fromWatch = true）
    const t0 = performance.now()
    await store.performRefresh(true)
    await new Promise(r => setTimeout(r, 30))
    const elapsedMs = performance.now() - t0

    assert(lastHeadPageLen <= 2000, `${tag} 后端 headPage 应为轻量切片，实际 ${lastHeadPageLen}`)
    assert(lastPayloadBytes < 1024 * 1024, `${tag} R4-1 前缀刷新载荷应远小于 7.71MB（<1MB），实际 ${lastPayloadBytes} 字节`)
    assert(store.totalLoaded === loadedCount + 1, `${tag} R4-3 已加载应为 ${loadedCount + 1}（最旧提交不被挤出），实际 ${store.totalLoaded}`)
    const realShas = store.commits.filter(c => !c.virtual).map(c => c.sha)
    assert(realShas.includes(oldestLoadedSha), `${tag} 最旧已加载提交不得被挤出`)
    assert(realShas[0] === fresh1.sha, `${tag} 新提交应增量前插到已加载头部`)
    assert(store.selectedShas.includes(oldestLoadedSha), `${tag} 最旧提交的选区应完整保留`)
    assert(diffFetchCalls === diffCallsBefore, `${tag} R4-2 普通提交选区未变时刷新不得重取 Diff（前 ${diffCallsBefore} / 后 ${diffFetchCalls}）`)
    assert(countLayoutTopoViolations(store) === 0, `${tag} 前缀快路径重建后拓扑违例必须为 0`)

    if (cursorNull) {
      assert(store.nextCursor === null && !store.hasMore, `${tag} 原游标 null 时前插后仍应 nextCursor=null、hasMore=false`)
    } else {
      assert(store.nextCursor === String(loadedCount + 1), `${tag} 游标应从 ${loadedCount} 偏移到 ${loadedCount + 1}，实际 ${store.nextCursor}`)
      requestedCursors.length = 0
      await store.loadMoreLocal()
      assert(requestedCursors.includes(String(loadedCount + 1)), `${tag} 续拉应从偏移后的游标 ${loadedCount + 1} 开始，实际请求游标 ${requestedCursors.join(',')}`)
      assert(store.totalLoaded > loadedCount + 1, `${tag} 续拉后应加载更多提交`)
      assert(countLayoutTopoViolations(store) === 0, `${tag} 续拉后拓扑违例必须为 0`)
    }
    console.log(`[R4-1] ${tag}: headPage=${lastHeadPageLen} 条, 载荷=${(lastPayloadBytes / 1024).toFixed(1)} KiB, performRefresh=${elapsedMs.toFixed(1)} ms`)
  }
}

// ===================== 用例组 8：分支来回切换后线性链不形成泳道阶梯 =====================
{
  const total = 14
  const oldOrder = Array.from({ length: total }, (_, i) => mkCommit(i, i + 1 < total ? i + 1 : null))
  let currentBranch = 'main'
  const mkBranchInfo = () => {
    const tipSha = currentBranch === 'main' ? oldOrder[0].sha : oldOrder[10].sha
    return {
      ...mkRepoInfo(tipSha),
      headBranch: currentBranch,
      defaultBranch: currentBranch,
      refs: [
        { name: 'main', fullName: 'refs/heads/main', sha: oldOrder[0].sha, kind: 'branch', isHead: currentBranch === 'main' },
        { name: 'feature', fullName: 'refs/heads/feature', sha: oldOrder[10].sha, kind: 'branch', isHead: currentBranch === 'feature' }
      ]
    }
  }
  globalThis.__git = {
    openLocalRepository: async () => [mkBranchInfo(), { commits: oldOrder, nextCursor: null, hasMore: false }],
    fetchWorktreeOverview: async () => ({ hasChanges: false, staged: 0, unstaged: 0, untracked: 0, untrackedPaths: [], truncated: false }),
    stopRepositoryWatch: async () => {},
    listUndoStack: async () => [],
    fetchCommitDetail: async (sha) => ({ sha, parents: [], author: '', email: '', time: 1, message: 'm', files: [] }),
    fetchCommitDiff: async (_p, sha) => emptyDiff(sha),
    switchBranch: async (_p, name) => { currentBranch = name; return mkBranchInfo() },
    refreshRepository: async () => ({
      info: mkBranchInfo(),
      added: [],
      addedTotal: 0,
      addedIsPrefix: false,
      addedTruncated: false,
      headPage: { commits: oldOrder, nextCursor: null, hasMore: false },
      totalCount: total,
      historyRewritten: false
    })
  }

  const { makeStore } = await import(pathToFileURL(outFile).href + '?v=8')
  const store = await makeStore()
  await store.openRepo('E:/mock-repo')
  assert(store.layout.nodes.filter(n => !n.virtual).every(n => n.lane === 0), '初始 main 线性链应全部在 lane 0')

  for (let round = 0; round < 5; round++) {
    const featInfo = await store.runSwitchBranch('feature', false)
    assert(!!featInfo, `第 ${round} 轮切到 feature 应成功: ${store.opsError}`)
    const featLanes = store.layout.nodes.filter(n => !n.virtual).map(n => n.lane)
    assert(countLayoutTopoViolations(store) === 0, `切到 feature 后拓扑违例必须为 0（round ${round}）`)
    assert(store.layout.maxLane <= 1 && new Set(featLanes).size === 1, `切到 feature 后线性链应在同一水平泳道（实际 lanes=${featLanes.join(',')}）`)

    const mainInfo = await store.runSwitchBranch('main', false)
    assert(!!mainInfo, `第 ${round} 轮切回 main 应成功: ${store.opsError}`)
    const mainLanes = store.layout.nodes.filter(n => !n.virtual).map(n => n.lane)
    assert(countLayoutTopoViolations(store) === 0, `切回 main 后拓扑违例必须为 0（round ${round}）`)
    assert(mainLanes.every(l => l === 0), `切回 main 后线性链应恢复全在 lane 0（实际 lanes=${mainLanes.join(',')}）`)
  }
}

console.log(JSON.stringify({
  ok: true,
  suite: 'test:regression',
  groups: [
    'P2-4-diff-race',
    'P2-5-cursor-and-empty-pages',
    'NEW-1-refresh-added-truncated-contract',
    'NEW-2-clear-selection-loading-reset',
    'NEW-3-loadmore-topology-guard',
    'NEW-4-refresh-nontruncated-interleaved',
    'R4-1-prefix-fastpath-payload-cursor-selection',
    'branch-switch-linear-lane-stability'
  ]
}))
rmSync(tmp, { recursive: true, force: true })
