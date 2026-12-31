// M5 提交工作台回归测试：
// A. 真实 Pinia store（仅 Mock services/git IPC 层）验证 F1–F7：
//    F1 只在选中 UNCOMMITTED 时加载文件列表、切仓库替换列表
//    F2 勾选暂存以后端返回的 changes 覆盖本地状态（非乐观翻转），失败不动勾选
//    F3 提交信息草稿在 watcher 刷新后保留、切仓库清空（按仓库路径保存草稿）
//    F4 提交成功闭环：清空信息、opsNotice 含短 sha+subject、前缀增量刷新、选区保留、Undo 栈首条为「提交 …」
//    F5 提交失败保留草稿与暂存态、commitError 展示、不产生选区跳变
//    F6 禁用态：空信息 / 无暂存 / commitBusy / 非 local 模式不发 IPC；连点只发一次请求
//    F7 提交后 runUndoLast：调用 undo_last、重新拉取工作区列表、UNCOMMITTED 节点重新出现且暂存数量正确
// B. 真实 CommitWorkbench.vue 服务端渲染（@vue/compiler-sfc 编译 + vue/server-renderer）验证 F8：
//    空态、错误条、截断提示、>200 行折叠提示、按钮禁用态、datalist 联想、提交预览
// C. 真实 CommitWorkbench.vue 用 Vue 自定义渲染器挂载验证 F9（R9-2）：
//    模拟浏览器原生翻转复选框 + change，后端失败后 DOM checked 必须回到原状，成功时与 store 一致
// 另含 F3 的 A→A 同仓重开草稿保留（R9-3）、F8/F9 的截断 stagedCount 诚实计数（R9-4）
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { compileScript, parse } from '@vue/compiler-sfc'

const root = resolve(import.meta.dirname, '..')
const tmp = mkdtempSync(join(tmpdir(), 'co-m5-test-'))
const outFile = join(tmp, 'm5-bundle.mjs')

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
export const getOpsErrorCode = (e) => (e && e.code) || ''
export const listenRepoChanged = async () => () => {}
${GIT_EXPORTS.map(name => `export const ${name} = (...a) => globalThis.__git[${JSON.stringify(name)}](...a)`).join('\n')}
`

/** esbuild 插件：用 @vue/compiler-sfc 把 .vue 单文件组件编译成 ESM（inlineTemplate）供 Node SSR 测试 */
function vuePlugin() {
  return {
    name: 'vue-sfc',
    setup(b) {
      b.onResolve({ filter: /\.vue$/ }, args => ({
        path: resolve(args.resolveDir, args.path),
        namespace: 'vue-sfc'
      }))
      b.onLoad({ filter: /.*/, namespace: 'vue-sfc' }, args => {
        const source = readFileSync(args.path, 'utf8')
        const { descriptor, errors } = parse(source, { filename: args.path })
        if (errors && errors.length) throw new Error(`SFC parse error in ${args.path}: ${errors[0].message}`)
        const id = createHash('sha256').update(args.path).digest('hex').slice(0, 8)
        const compiled = compileScript(descriptor, {
          id,
          inlineTemplate: true,
          templateOptions: { compilerOptions: { whitespace: 'condense' } }
        })
        return { contents: compiled.content, loader: 'ts', resolveDir: dirname(args.path) }
      })
    }
  }
}

await build({
  stdin: {
    contents: `
import { createSSRApp, createRenderer, h, nextTick } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { createPinia, getActivePinia, setActivePinia } from 'pinia'
import CommitWorkbench from './src/components/CommitWorkbench.vue'
import { useGraphStore } from './src/stores/graph.ts'

export function makeStore() {
  setActivePinia(createPinia())
  return useGraphStore()
}

export async function renderWith(setup) {
  const app = createSSRApp({ render: () => h(CommitWorkbench) })
  const pinia = createPinia()
  app.use(pinia)
  setActivePinia(pinia)
  const store = useGraphStore()
  if (setup) await setup(store)
  const html = await renderToString(app)
  return { html, store }
}

// 极简自定义渲染器宿主：把节点保存为纯对象，props 中 checked/disabled/value 直接写 el[key]，
// onXxx 存到 el.listeners.xxx，用于在 Node 中复刻「浏览器先原生翻转 checked 再派发 change」的真实顺序。
function createMiniRenderer() {
  // 字段尽量模拟 DOM 元素：v-model（vModelText 指令）会访问 addEventListener / tagName / value 等
  const make = (tag) => ({
    tag,
    tagName: String(tag).toUpperCase(),
    children: [],
    parent: null,
    text: '',
    props: {},
    listeners: {},
    domListeners: {},
    checked: false,
    disabled: false,
    value: '',
    composing: false,
    addEventListener(ev, fn) { this.domListeners[ev] = fn },
    removeEventListener(ev) { delete this.domListeners[ev] },
    dispatchEvent() { return true }
  })
  const insert = (child, parent, anchor) => {
    if (child.parent) {
      const i = child.parent.children.indexOf(child)
      if (i >= 0) child.parent.children.splice(i, 1)
    }
    child.parent = parent
    const idx = anchor ? parent.children.indexOf(anchor) : -1
    if (idx >= 0) parent.children.splice(idx, 0, child)
    else parent.children.push(child)
  }
  const remove = (child) => {
    const parent = child.parent
    if (!parent) return
    const i = parent.children.indexOf(child)
    if (i >= 0) parent.children.splice(i, 1)
    child.parent = null
  }
  return createRenderer({
    createElement: (tag) => make(tag),
    createText: (text) => { const n = make('#text'); n.text = text; return n },
    createComment: (text) => { const n = make('#comment'); n.text = text; return n },
    setText: (n, text) => { n.text = text },
    setElementText: (n, text) => {
      n.children = []
      if (text) {
        const t = make('#text')
        t.text = text
        t.parent = n
        n.children.push(t)
      }
    },
    insert,
    remove,
    parentNode: (n) => n.parent,
    nextSibling: (n) => {
      if (!n.parent) return null
      const i = n.parent.children.indexOf(n)
      return i >= 0 ? (n.parent.children[i + 1] || null) : null
    },
    patchProp(el, key, _prev, next) {
      if (key.startsWith('on') && key.length > 2) {
        el.listeners[key.slice(2).toLowerCase()] = next
        return
      }
      if (key === 'value' || key === 'checked' || key === 'disabled') {
        el[key] = next
      }
      el.props[key] = next
    }
  })
}

export async function mountWorkbench(store) {
  const renderer = createMiniRenderer()
  const app = renderer.createApp({ render: () => h(CommitWorkbench) })
  app.use(getActivePinia())
  const root = { tag: 'root', children: [], parent: null, text: '', props: {}, listeners: {} }
  app.mount(root)
  await nextTick()
  return { app, root, store, nextTick }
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
  define: { __VUE_OPTIONS_API__: 'true', __VUE_PROD_DEVTOOLS__: 'false', __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false' },
  plugins: [
    vuePlugin(),
    {
      name: 'mock-services-git',
      setup(b) {
        b.onResolve({ filter: /services[\\/]git$/ }, () => ({ path: 'mock-git', namespace: 'mock-git' }))
        b.onLoad({ filter: /.*/, namespace: 'mock-git' }, () => ({ contents: mockGitSource, loader: 'ts' }))
      }
    }
  ]
})

// ---------------- 断言工具 ----------------
let passed = 0
const failures = []
function assert(cond, msg) {
  if (!cond) {
    failures.push(msg)
    console.error('ASSERT FAILED:', msg)
  } else {
    passed++
  }
}
const tick = (ms = 30) => new Promise(r => setTimeout(r, ms))
const WORKTREE_SHA = 'UNCOMMITTED'

const shaOf = (i) => i.toString(16).padStart(40, '0')
const mkCommit = (i, parentIdx) => ({
  sha: shaOf(i),
  parents: parentIdx == null ? [] : [shaOf(parentIdx)],
  author: 't',
  time: 1700000000 - i * 10,
  subject: `commit ${i}`
})
const change = (path, x, y, oldPath = null) => ({ path, oldPath, indexStatus: x, worktreeStatus: y })
const isStagedEntry = (e) => e.indexStatus !== ' ' && e.indexStatus !== '?' && e.indexStatus !== '!'
const mkFileDiff = (path, additions = 1, deletions = 0) => ({
  path, oldPath: null, changeType: 'MODIFY', additions, deletions, isBinary: false,
  patch: '@@ -1,1 +1,1 @@\n-old\n+new\n', truncated: false
})
const mkDiff = (label, files = []) => ({
  files, totalFiles: files.length, additions: files.reduce((a, f) => a + f.additions, 0),
  deletions: files.reduce((a, f) => a + f.deletions, 0), truncated: false,
  baseLabel: 'HEAD', headLabel: label, mergeBase: null, untrackedFiles: []
})

const REPO = 'E:/mock-repo'
const REPO2 = 'E:/mock-repo-2'

/** 构造隔离的 Mock IPC 环境（多仓库由 path 区分） */
function createHarness() {
  const env = { repos: new Map(), calls: [], commitImpl: null, undoImpl: null, onStage: null }
  env.callsOf = (name) => env.calls.filter(c => c[0] === name)

  env.addRepo = (path, cfg = {}) => {
    const commits = cfg.commits ?? [mkCommit(0, 1), mkCommit(1, null)]
    const st = {
      path,
      commits,
      entries: (cfg.entries ?? []).map(e => ({ ...e })),
      headSha: cfg.headSha !== undefined ? cfg.headSha : commits[0]?.sha ?? null,
      headBranch: cfg.headBranch ?? 'main',
      nextCursor: cfg.nextCursor ?? null,
      hasMore: cfg.hasMore ?? false,
      totalCount: cfg.totalCount ?? commits.length,
      truncated: cfg.truncated ?? false,
      headUnborn: cfg.headUnborn ?? false,
      pendingAdded: [],
      historyRewritten: false,
      undoList: [],
      stagedDiffFiles: (cfg.stagedDiffFiles ?? []).map(f => (typeof f === 'string' ? mkFileDiff(f) : f)),
      diffScopes: []
    }
    env.repos.set(path, st)
    return st
  }

  const stOf = (p) => {
    const st = env.repos.get(p)
    if (!st) throw new Error(`mock: unknown repo ${p}`)
    return st
  }
  const infoOf = (st) => ({
    path: st.path,
    gitDir: st.path + '/.git',
    headSha: st.headSha,
    headBranch: st.headBranch,
    defaultBranch: 'main',
    refs: st.headBranch
      ? [{ name: st.headBranch, fullName: `refs/heads/${st.headBranch}`, sha: st.headSha || shaOf(0), kind: 'branch', isHead: true }]
      : [],
    stashes: []
  })
  const changesOf = (st) => ({
    entries: st.entries.map(e => ({ ...e })),
    truncated: !!st.truncated,
    headUnborn: !!st.headUnborn,
    stagedCount: stagedCountOf(st)
  })
  const stagedCountOf = (st) => st.entries.filter(isStagedEntry).length
  const overviewOf = (st) => {
    const staged = stagedCountOf(st)
    const untracked = st.entries.filter(e => e.indexStatus === '?' && e.worktreeStatus === '?').length
    const unstaged = st.entries.filter(e => !isStagedEntry(e) && !(e.indexStatus === '?' && e.worktreeStatus === '?')).length
    return {
      hasChanges: st.entries.length > 0, staged, unstaged, untracked,
      untrackedPaths: st.entries.filter(e => e.indexStatus === '?').slice(0, 20).map(e => e.path),
      truncated: !!st.truncated
    }
  }
  const stageOne = (st, p) => {
    const e = st.entries.find(x => x.path === p)
    if (!e) return false
    if (e.indexStatus === '?' && e.worktreeStatus === '?') {
      e.indexStatus = 'A'; e.worktreeStatus = ' '
    } else {
      e.indexStatus = e.worktreeStatus !== ' ' ? e.worktreeStatus : 'M'
      e.worktreeStatus = ' '
    }
    return true
  }
  const unstageOne = (st, p) => {
    const e = st.entries.find(x => x.path === p)
    if (!e) return false
    if (e.indexStatus === 'A') {
      e.indexStatus = '?'; e.worktreeStatus = '?'
    } else {
      const x = e.indexStatus
      e.worktreeStatus = e.worktreeStatus === ' ' ? x : e.worktreeStatus
      e.indexStatus = ' '
    }
    return true
  }
  const updateResult = (st) => ({ info: infoOf(st), changes: changesOf(st) })
  const buildRefresh = (st) => {
    const added = st.pendingAdded.slice()
    st.pendingAdded = []
    if (st.historyRewritten) {
      return {
        info: infoOf(st),
        added: [],
        headPage: { commits: st.commits.slice(), nextCursor: st.nextCursor, hasMore: st.hasMore },
        totalCount: st.totalCount,
        historyRewritten: true,
        addedTruncated: false,
        addedTotal: 0,
        addedIsPrefix: false
      }
    }
    if (added.length) {
      return {
        info: infoOf(st),
        added,
        addedTotal: added.length,
        addedIsPrefix: true,
        addedTruncated: false,
        headPage: { commits: st.commits.slice(0, 2), nextCursor: null, hasMore: false },
        totalCount: st.totalCount,
        historyRewritten: false
      }
    }
    return {
      info: infoOf(st),
      added: [],
      headPage: { commits: st.commits.slice(), nextCursor: st.nextCursor, hasMore: st.hasMore },
      totalCount: st.commits.length,
      historyRewritten: false,
      addedTruncated: false,
      addedTotal: 0,
      addedIsPrefix: false
    }
  }

  const rec = (name, ...args) => { env.calls.push([name, ...args]) }

  env.api = {
    openLocalRepository: async (p) => {
      rec('openLocalRepository', p)
      const st = stOf(p)
      return [infoOf(st), { commits: st.commits.slice(), nextCursor: st.nextCursor, hasMore: st.hasMore }]
    },
    fetchWorktreeOverview: async (p) => overviewOf(stOf(p)),
    fetchWorktreeChanges: async (p) => {
      rec('fetchWorktreeChanges', p)
      return changesOf(stOf(p))
    },
    fetchWorktreeDiff: async (p, scope) => {
      const st = stOf(p)
      st.diffScopes.push(scope)
      if (scope === 'staged') return mkDiff('暂存区 (Index)', st.stagedDiffFiles)
      return mkDiff(scope)
    },
    fetchCommitDiff: async () => mkDiff('commit'),
    fetchCommitDetail: async (_p, sha) => ({ sha, parents: [], author: 't', email: 't@t', time: 1, message: 'm', files: [] }),
    fetchStashDiff: async () => mkDiff('stash'),
    fetchGraphPage: async () => ({ commits: [], nextCursor: null, hasMore: false }),
    refreshRepository: async (p) => {
      rec('refreshRepository', p)
      return buildRefresh(stOf(p))
    },
    listUndoStack: async (p) => {
      const st = stOf(p)
      return (st.undoList || []).map(e => ({ ...e }))
    },
    stagePaths: async (p, paths) => {
      rec('stagePaths', p, paths)
      const st = stOf(p)
      if (env.onStage) return env.onStage('stage', st, paths)
      for (const one of paths) stageOne(st, one)
      return updateResult(st)
    },
    unstagePaths: async (p, paths) => {
      rec('unstagePaths', p, paths)
      const st = stOf(p)
      if (env.onStage) return env.onStage('unstage', st, paths)
      for (const one of paths) unstageOne(st, one)
      return updateResult(st)
    },
    stageAllPaths: async (p) => {
      rec('stageAllPaths', p)
      const st = stOf(p)
      for (const e of st.entries) if (!isStagedEntry(e)) stageOne(st, e.path)
      return updateResult(st)
    },
    unstageAllPaths: async (p) => {
      rec('unstageAllPaths', p)
      const st = stOf(p)
      for (const e of st.entries) if (isStagedEntry(e)) unstageOne(st, e.path)
      return updateResult(st)
    },
    commitWorktree: (p, message) => {
      rec('commitWorktree', p, message)
      const st = stOf(p)
      if (env.commitImpl) return env.commitImpl(st, message)
      return Promise.reject({ code: 'COMMIT_FAILED', message: 'mock commit not configured' })
    },
    undoLast: async (p) => {
      rec('undoLast', p)
      const st = stOf(p)
      if (env.undoImpl) return env.undoImpl(st)
      throw { code: 'UNDO_EMPTY', message: 'mock undo not configured' }
    },
    // 本套用例不触及的写操作/只读命令：缺失时显式报错，避免静默
    createBranch: async () => { throw new Error('unexpected createBranch') },
    createTag: async () => { throw new Error('unexpected createTag') },
    switchBranch: async () => { throw new Error('unexpected switchBranch') },
    compareCommits: async () => { throw new Error('unexpected compareCommits') },
    previewMerge: async () => { throw new Error('unexpected previewMerge') },
    findConflictCommits: async () => { throw new Error('unexpected findConflictCommits') },
    analyzeDivergence: async () => { throw new Error('unexpected analyzeDivergence') },
    getFileConflictSides: async () => { throw new Error('unexpected getFileConflictSides') },
    stopRepositoryWatch: async () => {}
  }
  return env
}

const bundle = await import(pathToFileURL(outFile).href)
const { makeStore, renderWith, mountWorkbench } = bundle

/** 在自定义渲染器生成的节点树中查找第一个满足条件的节点 */
function findNode(node, pred) {
  if (!node) return null
  if (pred(node)) return node
  for (const c of node.children || []) {
    const r = findNode(c, pred)
    if (r) return r
  }
  return null
}

// ===================== F1 workbench_loads_only_for_worktree_node =====================
{
  const env = createHarness()
  env.addRepo(REPO, { entries: [change('a.txt', 'M', ' '), change('b.txt', ' ', 'M')] })
  env.addRepo(REPO2, { entries: [change('other.txt', '?', '?')] })
  globalThis.__git = env.api
  const store = makeStore()
  await store.openRepo(REPO)

  assert(env.callsOf('fetchWorktreeChanges').length === 0, 'F1 打开仓库未选中工作区节点时不应加载文件列表')
  store.selectSingle(shaOf(0))
  await tick()
  assert(env.callsOf('fetchWorktreeChanges').length === 0, 'F1 选中真实提交不得触发 get_worktree_changes')
  assert(store.worktreeChanges === null, 'F1 选中真实提交后 worktreeChanges 仍为空')

  store.selectSingle(WORKTREE_SHA)
  await tick()
  assert(env.callsOf('fetchWorktreeChanges').length === 1, 'F1 选中 UNCOMMITTED 触发一次 get_worktree_changes')
  assert(store.worktreeChanges && store.worktreeChanges.entries.length === 2, 'F1 文件列表已加载 2 项')
  assert(store.stagedCount === 1, `F1 已暂存数量应为 1，实际 ${store.stagedCount}`)
  assert(store.commitPreview && store.commitPreview.headLabel === '暂存区 (Index)', 'F1 选中工作区节点后拉取暂存区预览')

  store.selectSingle(shaOf(1))
  await tick()
  assert(env.callsOf('fetchWorktreeChanges').length === 1, 'F1 从工作区切回真实提交不重复拉取列表')

  // 切仓库：列表被重置并替换为新仓库内容
  await store.openRepo(REPO2)
  assert(store.worktreeChanges === null, 'F1 切换仓库后旧仓库文件列表被清空')
  store.selectSingle(WORKTREE_SHA)
  await tick()
  const entries2 = store.worktreeChanges?.entries || []
  assert(entries2.length === 1 && entries2[0].path === 'other.txt', `F1 切仓库后列表被替换为新仓库内容: ${JSON.stringify(entries2)}`)
  assert(store.worktreeChangesLoading === false, 'F1 加载结束后 loading 复位')
}

// ===================== F2 toggle_stage_follows_backend_truth =====================
{
  const env = createHarness()
  const st = env.addRepo(REPO, { entries: [change('a.txt', 'M', ' '), change('b.txt', ' ', 'M')] })
  globalThis.__git = env.api
  const store = makeStore()
  await store.openRepo(REPO)
  store.selectSingle(WORKTREE_SHA)
  await tick()
  assert(store.stagedCount === 1, 'F2 初始已暂存 1 项')

  // 用延迟 Promise 验证「非乐观翻转」：请求在途时本地状态不变
  let release = null
  let stagedBeforeResolve = true
  env.onStage = async (kind, repoSt, paths) => {
    assert(kind === 'stage', `F2 对未暂存条目应调用 stage_paths，实际 ${kind}`)
    assert(paths.length === 1 && paths[0] === 'b.txt', 'F2 传入单个文件路径')
    await new Promise(res => { release = res })
    // 后端此时才真正变更
    for (const one of paths) {
      const e = repoSt.entries.find(x => x.path === one)
      e.indexStatus = 'M'; e.worktreeStatus = ' '
    }
    return { info: { path: repoSt.path, gitDir: repoSt.path + '/.git', headSha: repoSt.headSha, headBranch: repoSt.headBranch, defaultBranch: 'main', refs: [], stashes: [] }, changes: { entries: repoSt.entries.map(e => ({ ...e })), truncated: false, headUnborn: false } }
  }
  const p = store.toggleStage('b.txt')
  await tick(10)
  stagedBeforeResolve = store.worktreeChanges.entries.find(e => e.path === 'b.txt').indexStatus === ' '
  assert(stagedBeforeResolve, 'F2 请求在途时不得乐观翻转本地勾选态')
  assert(store.stagedCount === 1, 'F2 请求在途时 stagedCount 仍为 1')
  release()
  await p
  await tick()
  const after = store.worktreeChanges.entries.find(e => e.path === 'b.txt')
  assert(after.indexStatus === 'M' && after.worktreeStatus === ' ', 'F2 成功后以返回的 changes 覆盖本地状态')
  assert(store.stagedCount === 2, `F2 后端确认后已暂存数量为 2，实际 ${store.stagedCount}`)

  // 后端失败：勾选态保持原状且展示错误
  env.onStage = async () => { throw { code: 'INDEX_LOCKED', message: '另一个 Git 进程正在操作该仓库（锁文件占用），请稍后重试。' } }
  const ok = await store.toggleStage('a.txt')
  assert(ok === false, 'F2 后端失败返回 false')
  assert(store.commitError.includes('另一个 Git 进程'), `F2 失败原因展示在 commitError: ${store.commitError}`)
  const aEntry = store.worktreeChanges.entries.find(e => e.path === 'a.txt')
  assert(aEntry.indexStatus === 'M' && aEntry.worktreeStatus === ' ', 'F2 后端失败时勾选框保持原状（仍为已暂存）')
  assert(store.stagedCount === 2, 'F2 失败后 stagedCount 不变')
  const unstageCalls = env.callsOf('unstagePaths')
  assert(unstageCalls.length === 1 && unstageCalls[0][2][0] === 'a.txt', 'F2 已暂存条目取消勾选应调用 unstage_paths([a.txt])')
}

// ===================== F3 commit_message_survives_refresh =====================
{
  const env = createHarness()
  env.addRepo(REPO, { entries: [change('a.txt', 'M', ' ')] })
  env.addRepo(REPO2, { entries: [] })
  globalThis.__git = env.api
  const store = makeStore()
  await store.openRepo(REPO)
  store.selectSingle(WORKTREE_SHA)
  await tick()
  store.commitMessage = 'feat: 草稿标题\n\n正文第二行'
  assert(store.stagedCount === 1, 'F3 前置：已暂存 1 项')

  await store.performRefresh(true)
  await tick()
  assert(store.commitMessage === 'feat: 草稿标题\n\n正文第二行', `F3 watcher 刷新后提交信息不得丢失: ${JSON.stringify(store.commitMessage)}`)
  assert(store.worktreeChanges && store.worktreeChanges.entries.length === 1, 'F3 刷新后文件列表保留/刷新')
  assert(store.worktreeChanges.entries[0].indexStatus === 'M', 'F3 刷新后勾选态（暂存态）保持')

  await store.openRepo(REPO2)
  assert(store.commitMessage === '', `F3 切换仓库应清空草稿，实际 ${JSON.stringify(store.commitMessage)}`)

  // 切回原仓库恢复其按路径保存的草稿
  await store.openRepo(REPO)
  assert(store.commitMessage === 'feat: 草稿标题\n\n正文第二行', `F3 切回原仓库应恢复该仓库草稿: ${JSON.stringify(store.commitMessage)}`)

  // R9-3：重开同一仓库（A→A）不得清空正在编辑的草稿
  store.commitMessage = 'feat: 重开同仓仍保留的草稿'
  await store.openRepo(REPO)
  assert(store.commitMessage === 'feat: 重开同仓仍保留的草稿', `F3 重开同一仓库应保留草稿，实际 ${JSON.stringify(store.commitMessage)}`)
}

// ===================== F4 submit_commit_success_flow =====================
{
  const env = createHarness()
  const oldCommits = [mkCommit(0, 1), mkCommit(1, null)]
  const st = env.addRepo(REPO, {
    commits: oldCommits,
    entries: [change('a.txt', 'M', ' '), change('b.txt', ' ', 'M')],
    nextCursor: '2',
    hasMore: true,
    totalCount: 2,
    stagedDiffFiles: ['a.txt']
  })
  const newCommit = mkCommit(99, 1)
  env.commitImpl = async (repoSt, message) => {
    const subject = message.split('\n')[0].trim()
    repoSt.commits = [newCommit, ...repoSt.commits]
    repoSt.headSha = newCommit.sha
    repoSt.totalCount = repoSt.commits.length
    repoSt.pendingAdded = [newCommit]
    repoSt.entries = repoSt.entries.filter(e => !isStagedEntry(e))
    repoSt.stagedDiffFiles = []
    repoSt.undoList = [{
      id: 1, kind: 'commit', label: `提交 "${subject}"`, prevHeadRef: 'refs/heads/main', prevHeadOid: shaOf(0),
      expectedHeadRef: 'refs/heads/main', expectedHeadOid: newCommit.sha,
      changes: [{ refFullName: 'refs/heads/main', oldOid: shaOf(0), newOid: newCommit.sha }], createdAt: 1
    }]
    return { info: { path: repoSt.path, gitDir: repoSt.path + '/.git', headSha: repoSt.headSha, headBranch: repoSt.headBranch, defaultBranch: 'main', refs: [{ name: 'main', fullName: 'refs/heads/main', sha: repoSt.headSha, kind: 'branch', isHead: true }], stashes: [] }, oid: newCommit.sha, subject, files: 1, insertions: 1, deletions: 0, note: null }
  }
  globalThis.__git = env.api
  const store = makeStore()
  await store.openRepo(REPO)
  store.selectSingle(WORKTREE_SHA)
  await tick()
  store.commitMessage = 'feat: add a'
  assert(store.stagedCount === 1, 'F4 前置：1 项已暂存')
  assert(store.totalLoaded === 2 && store.nextCursor === '2', 'F4 前置：加载 2 条，游标 2')

  const done = await store.submitCommit()
  await tick()
  assert(!!done, 'F4 submitCommit 应成功')
  assert(env.callsOf('commitWorktree').length === 1, 'F4 只调用一次 commit_worktree')
  assert(env.callsOf('commitWorktree')[0][1] === REPO && env.callsOf('commitWorktree')[0][2] === 'feat: add a', 'F4 提交参数 path/message 正确')
  assert(store.commitMessage === '', `F4 成功后清空输入框，实际 ${JSON.stringify(store.commitMessage)}`)
  assert(store.opsNotice.includes(newCommit.sha.slice(0, 7)) && store.opsNotice.includes('feat: add a'), `F4 opsNotice 含短 sha 与 subject: ${store.opsNotice}`)
  assert(store.commitNotice.includes(newCommit.sha.slice(0, 7)), `F4 commitNotice 含短 sha: ${store.commitNotice}`)
  // 前缀增量刷新路径：游标 +1、已加载 +1、旧提交保留
  assert(store.totalLoaded === 3, `F4 前缀增量后已加载应为 3，实际 ${store.totalLoaded}`)
  assert(store.nextCursor === '3', `F4 前缀增量后游标应由 2 偏移到 3，实际 ${store.nextCursor}`)
  assert(store.commitMap.has(newCommit.sha) && store.commitMap.has(shaOf(0)) && store.commitMap.has(shaOf(1)), 'F4 新提交入图且旧提交不丢')
  assert(store.layout && store.layout.bySha.has(newCommit.sha), 'F4 新提交节点进入布局')
  assert(store.selectedShas.length === 1 && store.selectedShas[0] === WORKTREE_SHA, `F4 提交后选区仍为 UNCOMMITTED，实际 ${JSON.stringify(store.selectedShas)}`)
  assert(store.undoStack.length >= 1 && store.undoStack[0].label === '提交 "feat: add a"', `F4 Undo 栈首条为「提交 …」: ${JSON.stringify(store.undoStack[0]?.label)}`)
  assert(store.worktreeChanges && store.worktreeChanges.entries.length === 1 && store.worktreeChanges.entries[0].path === 'b.txt', 'F4 提交后工作区列表刷新为剩余改动')
  assert(store.stagedCount === 0, 'F4 提交后已暂存清空')
  assert(env.callsOf('fetchWorktreeChanges').length >= 2, 'F4 提交后重新拉取工作区列表')
}

// ===================== F11 stale_worktree_selection_pruned_after_full_commit =====================
// 实测反馈缺陷：把全部改动提交后 UNCOMMITTED 节点消失，但选区仍保留已不存在的 UNCOMMITTED，
// 右栏停在已消失的「工作区未提交」，此时再点真实提交会与之组成幽灵双选（双选对比卡出现已消失的条目）。
{
  const env = createHarness()
  const oldCommits = [mkCommit(0, 1), mkCommit(1, null)]
  const st = env.addRepo(REPO, {
    commits: oldCommits,
    entries: [change('a.txt', 'M', ' ')],
    nextCursor: '2',
    hasMore: true,
    totalCount: 2,
    stagedDiffFiles: ['a.txt']
  })
  const newCommit = mkCommit(99, 1)
  env.commitImpl = async (repoSt, message) => {
    const subject = message.split('\n')[0].trim()
    repoSt.commits = [newCommit, ...repoSt.commits]
    repoSt.headSha = newCommit.sha
    repoSt.totalCount = repoSt.commits.length
    repoSt.pendingAdded = [newCommit]
    repoSt.entries = [] // 全部改动都已提交 → 工作区干净 → UNCOMMITTED 节点消失
    repoSt.stagedDiffFiles = []
    return { info: { path: repoSt.path, gitDir: repoSt.path + '/.git', headSha: repoSt.headSha, headBranch: repoSt.headBranch, defaultBranch: 'main', refs: [{ name: 'main', fullName: 'refs/heads/main', sha: repoSt.headSha, kind: 'branch', isHead: true }], stashes: [] }, oid: newCommit.sha, subject, files: 1, insertions: 1, deletions: 0, note: null }
  }
  globalThis.__git = env.api
  const store = makeStore()
  await store.openRepo(REPO)
  store.selectSingle(WORKTREE_SHA)
  await tick()
  assert(store.commits.some(c => c.sha === WORKTREE_SHA), 'F11 前置：存在 UNCOMMITTED 节点')
  assert(store.selectedShas.join('|') === WORKTREE_SHA, 'F11 前置：选区为 UNCOMMITTED')
  store.commitMessage = 'feat: commit everything'

  const done = await store.submitCommit()
  await tick()
  assert(!!done, 'F11 submitCommit 应成功')
  assert(!store.commits.some(c => c.sha === WORKTREE_SHA), 'F11 工作区干净后 UNCOMMITTED 节点应消失')
  assert(store.layout ? !store.layout.bySha.has(WORKTREE_SHA) : true, 'F11 布局里也不应再有 UNCOMMITTED 节点')
  assert(store.selectedShas.length === 0, `F11 节点消失后选区必须自动清空（不得保留幽灵选区），实际 ${JSON.stringify(store.selectedShas)}`)
  assert(store.activeDiff === null && store.compareDiff === null, 'F11 选区清空后 activeDiff / compareDiff 归零')

  // 之后单击真实提交只能是单选，不能与已消失的 UNCOMMITTED 组成幽灵双选
  store.toggleSelect(newCommit.sha)
  await tick()
  assert(store.selectedShas.length === 1 && store.selectedShas[0] === newCommit.sha, `F11 再次点击真实提交应为单选，实际 ${JSON.stringify(store.selectedShas)}`)
  // 再点另一个真实提交才进入双选，且不含虚拟节点
  store.toggleSelect(shaOf(0))
  await tick()
  assert(store.selectedShas.length === 2 && store.selectedShas.every(s => s !== WORKTREE_SHA), `F11 双选只含真实提交，实际 ${JSON.stringify(store.selectedShas)}`)
}

// ===================== F5 submit_commit_failure_keeps_draft =====================
{
  const env = createHarness()
  const entriesBefore = [change('a.txt', 'M', ' '), change('b.txt', ' ', 'M')]
  env.addRepo(REPO, { entries: entriesBefore })
  globalThis.__git = env.api
  const store = makeStore()
  await store.openRepo(REPO)
  store.selectSingle(WORKTREE_SHA)
  await tick()
  store.commitMessage = 'fix: keep my draft'
  const selBefore = store.selectedShas.join('|')
  const refreshBefore = env.callsOf('refreshRepository').length

  env.commitImpl = async () => { throw { code: 'COMMIT_FAILED', message: '提交失败（可能被仓库 hook 拒绝）：\nhook-rejects-commit' } }
  const r1 = await store.submitCommit()
  await tick()
  assert(r1 === null, 'F5 提交失败返回 null')
  assert(store.commitMessage === 'fix: keep my draft', 'F5 失败后提交信息保留')
  assert(store.commitError.includes('hook-rejects-commit'), `F5 commitError 展示后端原因: ${store.commitError}`)
  assert(store.worktreeChanges.entries.length === 2 && store.worktreeChanges.entries[0].indexStatus === 'M', 'F5 失败后暂存/勾选状态原样保留')
  assert(store.stagedCount === 1, 'F5 失败后 stagedCount 不变')
  assert(store.selectedShas.join('|') === selBefore, 'F5 失败后选区不跳变')
  assert(env.callsOf('refreshRepository').length === refreshBefore, 'F5 失败不触发刷新')
  assert(store.commitBusy === false, 'F5 失败后 commitBusy 复位')

  env.commitImpl = async () => { throw { code: 'COMMIT_TIMEOUT', message: '提交超时（超过 60 秒），可能被 pre-commit / commit-msg 等 hook 阻塞；仓库未被修改。' } }
  const r2 = await store.submitCommit()
  assert(r2 === null && store.commitError.includes('提交超时'), `F5 COMMIT_TIMEOUT 同样保留草稿并内联展示: ${store.commitError}`)
  assert(store.commitMessage === 'fix: keep my draft', 'F5 超时后提交信息仍保留')
}

// ===================== F6 commit_button_disabled_states =====================
{
  const env = createHarness()
  env.addRepo(REPO, { entries: [change('a.txt', 'M', ' '), change('b.txt', ' ', 'M')] })
  globalThis.__git = env.api
  const store = makeStore()
  await store.openRepo(REPO)
  store.selectSingle(WORKTREE_SHA)
  await tick()
  assert(store.stagedCount === 1, 'F6 前置：1 项已暂存')

  // 1) 空信息
  store.commitMessage = '   '
  const rEmpty = await store.submitCommit()
  assert(rEmpty === null, 'F6 空信息提交被拒绝')
  assert(env.callsOf('commitWorktree').length === 0, 'F6 空信息不得发 commit IPC')
  assert(store.commitError.includes('请输入提交信息'), `F6 空信息给出提示: ${store.commitError}`)

  // 2) 无暂存
  store.commitMessage = 'valid message'
  store.worktreeChanges = { entries: [change('b.txt', ' ', 'M')], truncated: false, headUnborn: false }
  const rNoStaged = await store.submitCommit()
  assert(rNoStaged === null, 'F6 无暂存提交被拒绝')
  assert(env.callsOf('commitWorktree').length === 0, 'F6 无暂存不得发 commit IPC')
  assert(store.commitError.includes('没有已暂存'), `F6 无暂存给出提示: ${store.commitError}`)

  // 3) commitBusy
  store.worktreeChanges = { entries: [change('a.txt', 'M', ' ')], truncated: false, headUnborn: false }
  store.commitBusy = true
  const rBusy = await store.submitCommit()
  assert(rBusy === null && env.callsOf('commitWorktree').length === 0, 'F6 commitBusy 时拒绝提交且不发 IPC')
  store.commitBusy = false

  // 4) mode !== 'local'（压测模式语义）
  store.mode = 'mock'
  const rMode = await store.submitCommit()
  assert(rMode === null && env.callsOf('commitWorktree').length === 0, 'F6 非 local 模式拒绝提交且不发 IPC')
  store.mode = 'local'

  // 5) 连点只发一次请求
  let resolveCommit = null
  let commitCallCount = 0
  env.commitImpl = async (repoSt, message) => {
    commitCallCount++
    await new Promise(res => { resolveCommit = res })
    return { info: { path: repoSt.path, gitDir: repoSt.path + '/.git', headSha: repoSt.headSha, headBranch: repoSt.headBranch, defaultBranch: 'main', refs: [], stashes: [] }, oid: shaOf(77), subject: message, files: 1, insertions: 1, deletions: 0, note: null }
  }
  store.commitMessage = 'feat: double click guard'
  const p1 = store.submitCommit()
  const p2 = store.submitCommit()
  const p3 = store.submitCommit()
  assert(store.commitBusy === true, 'F6 提交进行中 commitBusy 为 true')
  assert(commitCallCount === 1, `F6 连点只应发一次 commit 请求，实际 ${commitCallCount}`)
  assert((await p2) === null && (await p3) === null, 'F6 进行中的重复调用立即返回 null')
  resolveCommit()
  await p1
  await tick()
  assert(store.commitBusy === false, 'F6 完成后 commitBusy 复位')
}

// ===================== F7 undo_after_commit_restores_staged_worktree_view =====================
{
  const env = createHarness()
  const oldCommits = [mkCommit(0, 1), mkCommit(1, null)]
  const st = env.addRepo(REPO, { commits: oldCommits, entries: [change('a.txt', 'M', ' ')], nextCursor: null, hasMore: false, totalCount: 2 })
  const newCommit = mkCommit(88, 1)
  env.commitImpl = async (repoSt, message) => {
    repoSt.commits = [newCommit, ...repoSt.commits]
    repoSt.headSha = newCommit.sha
    repoSt.totalCount = repoSt.commits.length
    repoSt.pendingAdded = [newCommit]
    repoSt.entries = []
    repoSt.stagedDiffFiles = []
    repoSt.undoList = [{ id: 2, kind: 'commit', label: '提交 "feat: undo me"', prevHeadRef: 'refs/heads/main', prevHeadOid: shaOf(0), expectedHeadRef: 'refs/heads/main', expectedHeadOid: newCommit.sha, changes: [{ refFullName: 'refs/heads/main', oldOid: shaOf(0), newOid: newCommit.sha }], createdAt: 2 }]
    return { info: { path: repoSt.path, gitDir: repoSt.path + '/.git', headSha: repoSt.headSha, headBranch: repoSt.headBranch, defaultBranch: 'main', refs: [], stashes: [] }, oid: newCommit.sha, subject: 'feat: undo me', files: 1, insertions: 1, deletions: 0, note: null }
  }
  env.undoImpl = async (repoSt) => {
    repoSt.undoList = []
    repoSt.headSha = shaOf(0)
    repoSt.commits = oldCommits.slice()
    repoSt.totalCount = oldCommits.length
    repoSt.historyRewritten = true
    repoSt.entries = [change('a.txt', 'M', ' ')]
    repoSt.stagedDiffFiles = ['a.txt']
    return { path: repoSt.path, gitDir: repoSt.path + '/.git', headSha: repoSt.headSha, headBranch: repoSt.headBranch, defaultBranch: 'main', refs: [], stashes: [] }
  }
  globalThis.__git = env.api
  const store = makeStore()
  await store.openRepo(REPO)
  store.selectSingle(WORKTREE_SHA)
  await tick()
  store.commitMessage = 'feat: undo me'
  await store.submitCommit()
  await tick()

  assert(!store.commits.some(c => c.sha === WORKTREE_SHA), 'F7 提交后工作区干净：UNCOMMITTED 节点消失')
  assert(store.stagedCount === 0, 'F7 提交后暂存清空')
  assert(store.undoStack.length === 1 && store.undoStack[0].kind === 'commit', 'F7 提交后撤销栈有 commit 条目')

  const undone = await store.runUndoLast()
  await tick(50)
  assert(!!undone, 'F7 runUndoLast 成功')
  assert(env.callsOf('undoLast').length === 1, 'F7 调用了 undo_last')
  assert(env.callsOf('fetchWorktreeChanges').length >= 2, `F7 撤销后重新拉取工作区文件列表，调用次数 ${env.callsOf('fetchWorktreeChanges').length}`)
  assert(store.commits.some(c => c.sha === WORKTREE_SHA), 'F7 撤销后 UNCOMMITTED 虚拟节点重新出现')
  assert(store.worktreeChanges && store.worktreeChanges.entries.length === 1 && store.worktreeChanges.entries[0].path === 'a.txt', 'F7 撤销后文件列表恢复')
  assert(store.stagedCount === 1, `F7 撤销后暂存数量正确（1），实际 ${store.stagedCount}`)
  assert(store.opsNotice.includes('已撤销'), `F7 撤销提示: ${store.opsNotice}`)
  assert(store.undoStack.length === 0, 'F7 撤销栈已空')
}

// ===================== F8 commit_workbench_ssr_states =====================
{
  const env = createHarness()
  env.addRepo(REPO, {
    entries: [change('a.txt', 'M', ' '), change('b.txt', ' ', 'M')],
    commits: [mkCommit(0, 1), mkCommit(1, null)]
  })
  globalThis.__git = env.api

  // 1) 未加载列表的初始态
  {
    const { html } = await renderWith((store) => {
      store.worktreeChanges = null
    })
    assert(html.includes('提交工作台'), 'F8 渲染提交工作台标题')
    assert(html.includes('尚未加载文件列表'), 'F8 未加载列表时展示提示')
    const commitBtn = (html.match(/<button[^>]*class="cw-btn cw-commit-btn"[^>]*>/) || [''])[0]
    assert(commitBtn.includes('disabled'), 'F8 未加载列表/无信息时提交按钮禁用')
    const allBtn = (html.match(/<button[^>]*disabled[^>]*>\s*全部暂存/) || [''])[0]
    assert(!!allBtn, 'F8 无条目时「全部暂存」禁用')
  }

  // 2) 空态（工作区干净）
  {
    const { html } = await renderWith((store) => {
      store.worktreeChanges = { entries: [], truncated: false, headUnborn: false }
      store.commitMessage = ''
    })
    assert(html.includes('工作区没有未提交的改动'), 'F8 空态文案')
    assert(html.includes('暂存区为空'), 'F8 暂存区为空的预览提示')
    assert(html.includes('已暂存 <!---->0') || html.includes('已暂存 0'), 'F8 空态展示已暂存 0')
  }

  // 3) 错误条 + 提示条
  {
    const { html } = await renderWith((store) => {
      store.worktreeChanges = { entries: [change('a.txt', 'M', ' ')], truncated: false, headUnborn: false }
      store.commitError = '提交失败（可能被仓库 hook 拒绝）：\nhook-rejects-commit'
      store.commitNotice = ''
    })
    assert(html.includes('cw-error'), 'F8 错误条容器存在')
    assert(html.includes('提交失败'), 'F8 错误条展示 commitError')
    assert(html.includes('hook-rejects-commit'), 'F8 错误条保留后端 stderr 文本')
  }
  {
    const { html } = await renderWith((store) => {
      store.worktreeChanges = { entries: [], truncated: false, headUnborn: false }
      store.commitError = ''
      store.commitNotice = '已提交 abcdef1 · feat: done（1 个文件，+1 −0）'
    })
    assert(html.includes('已提交 abcdef1') && html.includes('feat: done'), 'F8 成功提示 commitNotice 展示短 sha 与 subject')
  }

  // 4) 截断提示
  {
    const { html } = await renderWith((store) => {
      store.worktreeChanges = { entries: [change('a.txt', '?', '?')], truncated: true, headUnborn: false }
      store.commitError = ''
      store.commitNotice = ''
    })
    assert(html.includes('超过 4MiB 已截断'), 'F8 truncated=true 时展示截断提示')
    assert(html.includes('不受列表截断影响'), 'F8 截断提示说明全部暂存仍作用于完整工作区')
  }

  // 5) 空仓库提示
  {
    const { html } = await renderWith((store) => {
      store.worktreeChanges = { entries: [change('first.txt', 'A', ' ')], truncated: false, headUnborn: true }
    })
    assert(html.includes('空仓库首次提交'), 'F8 headUnborn=true 时展示空仓库首次提交提示')
  }

  // 6) 超过 200 行折叠提示
  {
    const many = Array.from({ length: 230 }, (_, i) => change(`f-${i}.txt`, '?', '?'))
    const { html } = await renderWith((store) => {
      store.worktreeChanges = { entries: many, truncated: false, headUnborn: false }
    })
    const rowCount = (html.match(/class="cw-row/g) || []).length
    assert(rowCount === 200, `F8 230 项列表最多渲染 200 行，实际 ${rowCount}`)
    assert(html.includes('还有 30 项未显示'), 'F8 展示「还有 N 项未显示」折叠提示')
    assert(html.includes('前 200 行'), 'F8 折叠提示说明上限 200 行')
  }

  // 7) 按钮禁用态：空信息 / 无暂存 / commitBusy / 非 local 模式 + 可用态
  const extractCommitBtn = (html) => (html.match(/<button[^>]*class="cw-btn cw-commit-btn"[^>]*>[^<]*<\/button>/) || [''])[0]

  {
    const { html } = await renderWith((store) => {
      store.worktreeChanges = { entries: [change('a.txt', 'M', ' ')], truncated: false, headUnborn: false }
      store.commitMessage = ''
      store.commitBusy = false
      store.opsBusy = false
      store.mode = 'local'
    })
    const btn = extractCommitBtn(html)
    assert(btn.includes('disabled'), 'F8 空信息时提交按钮禁用')
    assert(btn.includes('请先填写提交信息'), `F8 空信息禁用原因 tooltip: ${btn}`)
    assert(html.includes('全部取消暂存') && !(html.match(/<button[^>]*disabled[^>]*>\s*全部取消暂存/) || [''])[0], 'F8 有暂存时「全部取消暂存」可用')
  }
  {
    const { html } = await renderWith((store) => {
      store.worktreeChanges = { entries: [change('b.txt', ' ', 'M')], truncated: false, headUnborn: false }
      store.commitMessage = 'feat: no staged'
      store.commitBusy = false
      store.mode = 'local'
    })
    const btn = extractCommitBtn(html)
    assert(btn.includes('disabled'), 'F8 无暂存时提交按钮禁用')
    assert(btn.includes('没有已暂存的改动'), 'F8 无暂存禁用原因 tooltip')
  }
  {
    const { html } = await renderWith((store) => {
      store.worktreeChanges = { entries: [change('a.txt', 'M', ' ')], truncated: false, headUnborn: false }
      store.commitMessage = 'feat: busy'
      store.commitBusy = true
      store.mode = 'local'
    })
    const btn = extractCommitBtn(html)
    assert(btn.includes('disabled') && btn.includes('提交中…'), `F8 commitBusy 时按钮禁用且文案为提交中…: ${btn}`)
  }
  {
    const { html } = await renderWith((store) => {
      store.worktreeChanges = { entries: [change('a.txt', 'M', ' ')], truncated: false, headUnborn: false }
      store.commitMessage = 'feat: non local'
      store.commitBusy = false
      store.opsBusy = false
      store.mode = 'benchmark'
    })
    const btn = extractCommitBtn(html)
    assert(btn.includes('disabled'), 'F8 非 local 模式提交按钮禁用')
    assert(btn.includes('仅本地真实仓库可提交'), 'F8 非 local 模式禁用原因 tooltip')
    storeFixMode()
  }
  {
    const { html } = await renderWith((store) => {
      store.worktreeChanges = { entries: [change('a.txt', 'M', ' ')], truncated: false, headUnborn: false }
      store.commitMessage = 'feat: ready'
      store.commitBusy = false
      store.opsBusy = false
      store.mode = 'local'
    })
    const btn = extractCommitBtn(html)
    assert(btn.length > 0 && !btn.includes('disabled'), `F8 信息非空且有暂存时提交按钮可用: ${btn}`)
    assert(btn.includes('Ctrl+Enter'), 'F8 提交按钮提示 Ctrl+Enter')
    storeFixMode()
  }

  // 8) 文件行：勾选态 / 状态徽标 / 重命名 oldPath / 预览统计 (+N −M) 与 DiffViewer 预览
  {
    const { html } = await renderWith((store) => {
      store.worktreeChanges = {
        entries: [
          change('renamed.txt', 'R', ' ', 'old.txt'),
          change('a[1].txt', '?', '?'),
          change('both.txt', 'M', 'M')
        ],
        truncated: false,
        headUnborn: false
      }
      store.commitError = ''
      store.commitNotice = ''
      store.mode = 'local'
      store.commitPreview = mkDiff('暂存区 (Index)', [mkFileDiff('renamed.txt', 3, 1)])
    })
    assert(html.includes('暂存:重命名'), 'F8 状态徽标展示暂存:重命名')
    assert(html.includes('old.txt → ') && html.includes('renamed.txt'), 'F8 重命名条目展示 旧路径 → 新路径')
    assert(html.includes('未跟踪'), 'F8 未跟踪条目徽标')
    assert(html.includes('暂存:修改 · 工作区:修改'), 'F8 MM 条目组合徽标')
    assert(html.includes('+3') && html.includes('−1'), 'F8 预览统计 +N −M 展示')
    assert(html.includes('本次提交预览（已暂存 2 个文件）') || html.includes('本次提交预览'), 'F8 本次提交预览标题')
    assert(html.includes('renamed.txt'), 'F8 预览 DiffViewer 渲染暂存文件')
    const checkedBoxes = (html.match(/type="checkbox"[^>]*checked/g) || []).length
    assert(checkedBoxes >= 2, `F8 已暂存条目复选框应为 checked（含重命名/MM 共 2 项），实际 ${checkedBoxes}`)
  }

  // 9) datalist 联想：最近提交标题（去重、上限 50）
  {
    const commits = Array.from({ length: 60 }, (_, i) => ({ ...mkCommit(i, i + 1 < 60 ? i + 1 : null), subject: `subject ${i}` }))
    commits[0].subject = 'subject 1' // 制造重复
    const { html } = await renderWith((store) => {
      store.commits = commits
      store.worktreeChanges = { entries: [], truncated: false, headUnborn: false }
    })
    const options = html.match(/<option value="subject \d+"/g) || []
    assert(html.includes('<datalist id="cw-subject-list"'), 'F8 datalist 容器存在')
    assert(options.length === 50, `F8 datalist 最多 50 条去重标题，实际 ${options.length}`)
    assert(options.filter(o => o.includes('subject 1"')).length === 1, 'F8 datalist 标题去重')
  }
}

/** 恢复 SSR 测试中被临时改为 benchmark 的共享 store 模式（renderWith 每次新建 store，此调用仅为语义清晰保留） */
function storeFixMode() {}

// ===================== F9 checkbox_dom_rollback_on_failure (R9-2) =====================
// 真实 CommitWorkbench.vue 挂载到极简自定义渲染器，复刻「浏览器先原生翻转 checked → 派发 change」，
// 验证后端失败时勾选框 DOM 回到原状、成功后与 store 状态一致（SSR 无法覆盖交互事件）。
{
  const env = createHarness()
  env.addRepo(REPO, { entries: [change('a.txt', ' ', 'M')] })
  env.onStage = async () => { throw { code: 'INDEX_LOCKED', message: '另一个 Git 进程正在操作该仓库（锁文件占用），请稍后重试。' } }
  globalThis.__git = env.api
  const store = makeStore()
  await store.openRepo(REPO)
  await store.loadWorktreeChanges()
  const { root, nextTick } = await mountWorkbench(store)
  const cb = findNode(root, n => n.tag === 'input' && String(n.props['aria-label'] || '') === '暂存 a.txt')
  assert(!!cb, 'F9 挂载后找到 a.txt 复选框')
  assert(cb.checked === false, `F9 未暂存条目初始 checked=false，实际 ${cb && cb.checked}`)
  assert(store.stagedCount === 0, 'F9 前置：已暂存 0 项')

  // 模拟浏览器：原生翻转 checked，再派发 change
  cb.checked = true
  cb.listeners.change({ target: cb })
  await tick(60)
  await nextTick()
  assert(store.commitError.includes('另一个 Git 进程'), `F9 失败原因展示在 commitError: ${store.commitError}`)
  assert(cb.checked === false, `F9 后端失败后勾选框 DOM 必须回滚为未勾选，实际 checked=${cb.checked}`)
  const row = store.worktreeChanges.entries.find(e => e.path === 'a.txt')
  assert(row.indexStatus === ' ' && store.stagedCount === 0, 'F9 失败后 store 状态保持未暂存且不误计已暂存')
  const stagedBadge = findNode(root, n => n.tag === 'span' && String(n.props.class || '').includes('cw-badge'))
  assert(stagedBadge && String(stagedBadge.children.map(c => c.text).join('')).includes('工作区'), 'F9 失败后行徽标仍为未暂存')
}

// ===================== F9b checkbox_dom_success_keeps_checked =====================
{
  const env = createHarness()
  env.addRepo(REPO, { entries: [change('a.txt', ' ', 'M')] })
  globalThis.__git = env.api
  const store = makeStore()
  await store.openRepo(REPO)
  await store.loadWorktreeChanges()
  const { root, nextTick } = await mountWorkbench(store)
  const cb = findNode(root, n => n.tag === 'input' && String(n.props['aria-label'] || '') === '暂存 a.txt')
  assert(!!cb && cb.checked === false, 'F9b 挂载后未暂存条目未勾选')
  cb.checked = true
  cb.listeners.change({ target: cb })
  await tick(100)
  await nextTick()
  assert(store.stagedCount === 1, `F9b 成功后 store stagedCount=1，实际 ${store.stagedCount}`)
  const cb2 = findNode(root, n => n.tag === 'input' && String(n.props['aria-label'] || '') === '暂存 a.txt')
  assert(cb2 && cb2.checked === true, `F9b 成功后复选框保持勾选，实际 ${cb2 && cb2.checked}`)
  assert(store.commitError === '', 'F9b 成功后无错误提示')
}

// ===================== F10 truncated_staged_count_decoupled (R9-4) =====================
// 4MiB 截断导致 entries 漏掉已暂存条目时，stagedCount 取后端 diff --cached 精确值，提交按钮不得误禁用。
{
  const { html, store } = await renderWith((s) => {
    s.worktreeChanges = { entries: [change('u.txt', '?', '?')], truncated: true, headUnborn: false, stagedCount: 2 }
    s.commitMessage = 'feat: truncated staged count'
    s.commitBusy = false
    s.opsBusy = false
    s.mode = 'local'
    s.commitPreview = mkDiff('暂存区 (Index)', [mkFileDiff('a.txt', 1, 0)])
  })
  assert(store.stagedCount === 2, `F10 stagedCount 优先取后端精确值 2，实际 ${store.stagedCount}`)
  const btn = (html.match(/<button[^>]*class="cw-btn cw-commit-btn"[^>]*>[^<]*<\/button>/) || [''])[0]
  assert(btn.length > 0 && !btn.includes('disabled'), `F10 截断且后端 stagedCount>0 时提交按钮必须可用: ${btn}`)
  assert(html.includes('已暂存 <!--[-->2') || html.includes('已暂存 2'), 'F10 头部/预览区展示后端精确已暂存数')
  assert(!html.includes('暂存区为空'), 'F10 截断时不得误报暂存区为空')
  assert(html.includes('超过 4MiB 已截断'), 'F10 截断提示仍在')

  // 旧数据 / 测试 mock 缺少 stagedCount 字段时回退按 entries 统计
  const legacy = await renderWith((s) => {
    s.worktreeChanges = { entries: [change('a.txt', 'M', ' '), change('b.txt', ' ', 'M')], truncated: false, headUnborn: false }
  })
  assert(legacy.store.stagedCount === 1, `F10 stagedCount 缺失时回退按 entries 统计应为 1，实际 ${legacy.store.stagedCount}`)
}

// ---------------- 汇总 ----------------
if (failures.length) {
  console.error(`\nFAILED: ${failures.length} assertion(s) failed, ${passed} passed`)
  try { rmSync(tmp, { recursive: true, force: true }) } catch {}
  process.exit(1)
}
console.log(JSON.stringify({ ok: true, suite: 'test:m5', assertions: passed }))
try { rmSync(tmp, { recursive: true, force: true }) } catch {}
