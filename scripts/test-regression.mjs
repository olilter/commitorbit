// 报告回归测试：打包真实 Pinia store（仅 Mock services/git IPC 层），验证：
// - P2-4：取消选择到空选区、双虚拟节点早退、Stash 消失时，过期慢 IPC Diff 响应不得回填覆盖
// - P2-5：外部新增分支提交前插后 nextCursor 同步偏移；loadMoreLocal 自动跳过全重复空页且保持拓扑
import { build } from 'esbuild'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = resolve(import.meta.dirname, '..')
const tmp = mkdtempSync(join(tmpdir(), 'co-store-test-'))
const outFile = join(tmp, 'store-bundle.mjs')

const GIT_EXPORTS = [
  'analyzeDivergence', 'compareCommits', 'createBranch', 'createTag', 'fetchCommitDetail',
  'fetchCommitDiff', 'fetchGraphPage', 'fetchStashDiff', 'fetchWorktreeDiff', 'fetchWorktreeOverview',
  'findConflictCommits', 'getFileConflictSides', 'listUndoStack', 'openLocalRepository',
  'previewMerge', 'refreshRepository', 'stopRepositoryWatch', 'switchBranch', 'undoLast'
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

// ===================== 用例组 2：P2-5 前插游标偏移 + 空页连续拉取 =====================
{
  // 初始后端 order：0..10399 共 10,400 个提交；初始加载前 400 条
  const oldOrder = Array.from({ length: 10400 }, (_, i) => mkCommit(i, i + 1 < 10400 ? i + 1 : null))
  const loaded0 = oldOrder.slice(0, 400)
  // 外部新增 1000 个新分支提交（模拟位于 order 头部区间的新提交 sha 段 10000..10999）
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
    refreshRepository: async () => ({
      info: mkRepoInfo(fresh1000[0].sha),
      added: fresh1000,
      headPage: { commits: fresh1000.slice(0, 400), nextCursor: '400', hasMore: true },
      totalCount: fullOrder.length,
      historyRewritten: false,
      addedTruncated: false
    })
  }
  const { makeStore } = await import(pathToFileURL(outFile).href + '?v=2')
  const store = await makeStore()
  await store.openRepo('E:/mock-repo')
  assert(store.nextCursor === '400' && store.totalLoaded === 400, '前置：初始加载 400，游标 400')

  await store.performRefresh(false)
  assert(store.totalLoaded === 1400, `前插后已加载应为 1400，实际 ${store.totalLoaded}`)
  assert(store.nextCursor === '1400', `前插 1000 后游标应偏移到 1400，实际 ${store.nextCursor}`)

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

console.log(JSON.stringify({ ok: true, suite: 'test:regression', groups: ['P2-4-diff-race', 'P2-5-cursor-and-empty-pages'] }))
rmSync(tmp, { recursive: true, force: true })
