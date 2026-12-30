// M2 纯前端不变量测试：前插合并严格拓扑 + 视角补偿屏幕零位移 + 虚拟节点入图 + laneHints + Diff 解析
const { parseUnifiedHunks } = await import('../src/core/diff.ts')
const { createLayoutState, appendLayout, applyOffsets, computeMainChain } = await import('../src/core/layout.ts')
const { composeDisplayCommits, buildLaneHints, countTopologyViolations, WORKTREE_SHA } = await import('../src/core/refresh.ts')

function assert(cond, msg) {
  if (!cond) {
    console.error('ASSERT FAILED:', msg)
    process.exit(1)
  }
}

const refs = [
  { name: 'main', fullName: 'refs/heads/main', sha: 'b'.repeat(40), kind: 'branch', isHead: true },
  { name: 'feature/a', fullName: 'refs/heads/feature/a', sha: 'c'.repeat(40), kind: 'branch', isHead: false }
]
const oldReal = [
  { sha: 'b'.repeat(40), parents: ['d'.repeat(40)], author: 'A', time: 200, subject: 'old head' },
  { sha: 'c'.repeat(40), parents: ['d'.repeat(40)], author: 'B', time: 190, subject: 'side branch tip' },
  { sha: 'd'.repeat(40), parents: [], author: 'A', time: 100, subject: 'root' }
]
const stashes = [
  { index: 0, selector: 'stash@{0}', virtualSha: 'STASH-aaa111', oid: 'e'.repeat(40), baseSha: 'd'.repeat(40), message: 'On main: wip', time: 150 }
]
const worktreeClean = { hasChanges: false, staged: 0, unstaged: 0, untracked: 0, untrackedPaths: [] }
const worktreeDirty = { hasChanges: true, staged: 1, unstaged: 2, untracked: 3, untrackedPaths: ['u.txt'] }

const screenCam = { x: -500, y: 30, scale: 1.25 }
const offsets = new Map([
  ['b'.repeat(40), { dx: 17, dy: -9 }],
  ['c'.repeat(40), { dx: -33, dy: 21 }]
])

for (const orientation of ['orbit', 'compact']) {
  // 初始布局：仅旧真实节点（干净工作区 + 无 stash 或含 stash 两种情况都测）
  const initialDisplay = composeDisplayCommits(oldReal, worktreeClean, [], oldReal[0].sha)
  const st1 = createLayoutState(refs, 'main', orientation)
  appendLayout(st1, initialDisplay, refs, 'main')
  computeMainChain(st1, new Map(oldReal.map(c => [c.sha, c])), 'main', refs)
  applyOffsets(st1, offsets)

  // 记录旧节点屏幕坐标（考虑镜头）
  const oldScreen = new Map()
  for (let i = 0; i < st1.count; i++) {
    const n = st1.nodes[i]
    oldScreen.set(n.sha, {
      sx: (n.x - screenCam.x) * screenCam.scale,
      sy: (n.y - screenCam.y) * screenCam.scale,
      lane: n.lane
    })
  }

  // 外部提交产生 2 个新真实节点（N2 是 N1 的子，N1 父是旧 HEAD）
  const added = [
    { sha: '2'.repeat(40), parents: ['1'.repeat(40)], author: 'A', time: 320, subject: 'new commit 2' },
    { sha: '1'.repeat(40), parents: ['b'.repeat(40)], author: 'A', time: 300, subject: 'new commit 1' }
  ]
  const display2 = composeDisplayCommits([...added, ...oldReal], worktreeDirty, stashes, added[0].sha)
  const hints = buildLaneHints(st1)
  const st2 = createLayoutState(refs, 'main', orientation)
  appendLayout(st2, display2, refs, 'main', hints)
  computeMainChain(st2, new Map([...added, ...oldReal].map(c => [c.sha, c])), 'main', refs)
  applyOffsets(st2, offsets)

  // 1) 严格拓扑：所有父节点下标 > 子节点下标（含虚拟节点）
  const v = countTopologyViolations(display2, st2.bySha)
  assert(v === 0, `[${orientation}] 拓扑违例 ${v}`)

  // 2) 虚拟节点字段与边已生成
  const wtIdx = st2.bySha.get(WORKTREE_SHA)
  assert(wtIdx === 0 && st2.nodes[wtIdx].virtual === 'worktree', '工作区虚拟节点在 index 0')
  const stashIdx = st2.bySha.get('STASH-aaa111')
  assert(stashIdx !== undefined && st2.nodes[stashIdx].virtual === 'stash', 'Stash 虚拟节点入图')
  assert(st2.childEdges[wtIdx]?.length === 1, '工作区节点到 HEAD 有边')

  // 3) 镜头补偿后所有旧节点屏幕像素位置完全不变、泳道不变、拖拽偏移保留
  const anchorIdx = st2.bySha.get(oldReal[0].sha)
  const newAnchor = st2.nodes[anchorIdx]
  const oldAnchorB = st1.nodes[0]
  const cam2 = { x: screenCam.x + (newAnchor.bx - oldAnchorB.bx), y: screenCam.y + (newAnchor.by - oldAnchorB.by), scale: screenCam.scale }
  for (const old of oldReal) {
    const ni = st2.bySha.get(old.sha)
    const n = st2.nodes[ni]
    const sx = (n.x - cam2.x) * cam2.scale
    const sy = (n.y - cam2.y) * cam2.scale
    const prev = oldScreen.get(old.sha)
    assert(Math.abs(sx - prev.sx) < 1e-6 && Math.abs(sy - prev.sy) < 1e-6, `[${orientation}] ${old.sha.slice(0,6)} 屏幕位移非零: (${sx - prev.sx}, ${sy - prev.sy})`)
    assert(n.lane === prev.lane, `[${orientation}] ${old.sha.slice(0,6)} 泳道改变 ${prev.lane} -> ${n.lane}`)
    const off = offsets.get(old.sha) ?? { dx: 0, dy: 0 }
    assert(n.x === n.bx + off.dx && n.y === n.by + off.dy, '拖拽偏移保留')
  }

  // 4) 线性候选区间不变量：bx 与 index 严格满足公式
  for (let i = 0; i < st2.count; i++) {
    const n = st2.nodes[i]
    const expectBx = orientation === 'orbit' ? -i * st2.colGap : n.lane * st2.colGap
    assert(n.bx === expectBx, `index↔bx 线性映射破坏 at ${i}`)
  }
}

// Diff 解析测试
const patch = [
  'diff --git a/a.txt b/a.txt',
  'index 111..222 100644',
  '--- a/a.txt',
  '+++ b/a.txt',
  '@@ -1,3 +1,4 @@ export function foo()',
  ' ctx1',
  '-old',
  '+new1',
  '+new2',
  ' ctx3',
  '\\ No newline at end of file',
  '@@ -10,0 +12,1 @@',
  '+tail'
].join('\n')
const hunks = parseUnifiedHunks(patch)
assert(hunks.length === 2, '应解析出 2 个 hunk')
assert(hunks[0].section === 'export function foo()', '解析 hunk section')
assert(hunks[0].lines[0].type === 'CONTEXT' && hunks[0].lines[0].oldLine === 1 && hunks[0].lines[0].newLine === 1, '首行上下文行号')
assert(hunks[0].lines[1].type === 'DELETE' && hunks[0].lines[1].oldLine === 2 && hunks[0].lines[1].newLine === null, '删除行行号')
assert(hunks[0].lines[2].type === 'ADD' && hunks[0].lines[2].newLine === 2, '新增行行号')
assert(hunks[0].lines[3].type === 'ADD' && hunks[0].lines[3].newLine === 3, '连续新增第二行行号')
assert(hunks[1].lines[0].newLine === 12, '第二个 hunk 起始新行号')

console.log(JSON.stringify({ ok: true, checks: 'strict-topology, virtual-nodes, zero-screen-shift, lane-hints, drag-offsets, linear-range, diff-hunks' }))
