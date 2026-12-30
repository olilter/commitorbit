// Node 原生执行 TS：验证 10 万条星轨布局耗时、拓扑正确性、追加 5 万条老节点零位移
const { generateBenchmark } = await import('../src/core/benchmark.ts')
const { createLayoutState, appendLayout, computeMainChain, edgeGeometry } = await import('../src/core/layout.ts')

const t0 = performance.now()
const ds = generateBenchmark(100000)
const tData = performance.now() - t0

const t1 = performance.now()
const st = createLayoutState(ds.refs, ds.defaultBranch, 'orbit')
appendLayout(st, ds.commits, ds.refs, ds.defaultBranch)
const tLayout = performance.now() - t1

// 验证拓扑：bySha 里父提交下标严格大于子提交下标
let checked = 0
let violations = 0
for (const c of ds.commits) {
  const ci = st.bySha.get(c.sha)
  for (const p of c.parents) {
    const pi = st.bySha.get(p)
    if (pi !== undefined) { checked++; if (pi <= ci) violations++ }
  }
}

const cm = new Map(ds.commits.map(c => [c.sha, c]))
const mainSet = computeMainChain(st, cm, 'main', ds.refs)

// 快照所有老节点坐标
const snapshotX = st.nodes.map(n => n.bx)
const snapshotY = st.nodes.map(n => n.by)

const t2 = performance.now()
const ds2 = generateBenchmark(150000)
const slice = ds2.commits.slice(100000)
appendLayout(st, slice, ds2.refs, ds2.defaultBranch)
const tAppend = performance.now() - t2

let moved = 0
for (let i = 0; i < 100000; i++) {
  if (st.nodes[i].bx !== snapshotX[i] || st.nodes[i].by !== snapshotY[i]) moved++
}

console.log(JSON.stringify({
  count: st.count,
  dataGenMs: +tData.toFixed(1),
  layoutMs: +tLayout.toFixed(1),
  append50kMs: +tAppend.toFixed(1),
  checkedEdges: checked,
  topologyViolations: violations,
  oldNodesMovedAfterAppend: moved,
  mainChainLen: mainSet.size,
  maxLane: st.maxLane,
  sampleEdge: edgeGeometry(st.nodes[0], st.nodes[1], 'orbit', 0, st.laneGap, st.colGap).map(v => Math.round(v))
}, null, 2))

if (violations !== 0 || moved !== 0) {
  console.error('LAYOUT INVARIANT FAILED')
  process.exit(1)
}

// 宽松性能回归护栏：基线约 layoutMs≈200ms / append50kMs≈335ms，
// 阈值留出 6~9 倍余量以容忍桌面机器负载抖动，专防 O(N²) 级算法退化。
const LAYOUT_BUDGET_MS = 2000
const APPEND_BUDGET_MS = 3000
if (tLayout > LAYOUT_BUDGET_MS || tAppend > APPEND_BUDGET_MS) {
  console.error(`PERF REGRESSION FAILED: layoutMs=${tLayout.toFixed(1)} (budget ${LAYOUT_BUDGET_MS}), append50kMs=${tAppend.toFixed(1)} (budget ${APPEND_BUDGET_MS})`)
  process.exit(1)
}
