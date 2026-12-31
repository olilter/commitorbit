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

// 分支来回切换（含切到旧祖先分支导致 defaultBranch 改变）布局回归：不得出现逐节点递增泳道斜阶梯，连线贝塞尔不回头打卷
{
  const { edgeGeometry } = await import('../src/core/layout.ts')
  const shas = Array.from({ length: 14 }, (_, i) => (4000000 + i).toString(16).padStart(8, '0') + '0'.repeat(32))
  const chain = shas.map((s, i) => ({ sha: s, parents: i + 1 < shas.length ? [shas[i + 1]] : [], author: 't', time: 100 - i, subject: 'c' + i }))
  const bySha = new Map(chain.map((c, i) => [c.sha, i]))
  const refsMain = [
    { name: 'main', fullName: 'refs/heads/main', sha: shas[0], kind: 'branch', isHead: true },
    { name: 'feature', fullName: 'refs/heads/feature', sha: shas[10], kind: 'branch', isHead: false }
  ]
  const refsFeat = refsMain.map(r => ({ ...r, isHead: r.name === 'feature' }))
  let prev = createLayoutState(refsMain, 'main', 'orbit')
  appendLayout(prev, chain, refsMain, 'main')
  computeMainChain(prev, new Map(chain.map(c => [c.sha, c])), 'main', refsMain)
  assert(prev.maxLane === 0, '初始线性链应全部在 lane 0')

  for (let round = 0; round < 5; round++) {
    for (const [rList, defB, backMain] of [[refsFeat, 'feature', false], [refsMain, 'main', true]]) {
      const st = createLayoutState(rList, defB, 'orbit')
      appendLayout(st, chain, rList, defB, buildLaneHints(prev))
      computeMainChain(st, new Map(chain.map(c => [c.sha, c])), defB, rList)
      assert(countTopologyViolations(chain) === 0, `第 ${round} 轮切分支拓扑违例`)
      assert(st.maxLane <= 1, `切分支后线性链不得逐节点递增泳道，实际 maxLane=${st.maxLane}（lanes=${st.nodes.map(n => n.lane)}）`)
      if (backMain) {
        assert(st.nodes.every(n => n.lane === 0 && n.by === 0), `切回 main 后线性链应恢复全在 lane 0（实际 lanes=${st.nodes.map(n => n.lane)}）`)
      }
      for (let i = 0; i < chain.length - 1; i++) {
        const c = st.nodes[i]
        const p = st.nodes[i + 1]
        const [, , c1x, , c2x, , x2] = edgeGeometry(c, p, 'orbit', c.lane, st.laneGap, st.colGap)
        const dx = x2 - c.x
        assert(
          (c1x - c.x) * dx >= 0 && (x2 - c2x) * dx >= 0 && Math.abs(c1x - c.x) < Math.abs(dx),
          `orbit 贝塞尔控制点 x 非单调可能打卷: c1x=${c1x}, c2x=${c2x}, x1=${c.x}, x2=${x2}`
        )
      }
      prev = st
    }
  }
  assert(bySha.size === chain.length, '线性链索引完整')
}

// R6-1 横向星轨取景与窗口尺寸变化锚定：主链（世界 y=0）不得贴画布顶边被裁切，resize 后也不得漂移出可视区
{
  const {
    ORBIT_TOP_PAD,
    orbitDefaultCamera,
    anchorCameraOnResize,
    worldToScreen
  } = await import('../src/core/viewport.ts')
  const { ORBIT_SPACING } = await import('../src/core/layout.ts')
  assert(ORBIT_TOP_PAD >= 60, `ORBIT_TOP_PAD 应覆盖节点半径与标签高度，实际 ${ORBIT_TOP_PAD}`)
  for (const view of [{ width: 1200, height: 900 }, { width: 1600, height: 760 }, { width: 960, height: 640 }]) {
    const cam = orbitDefaultCamera(view)
    const [x0, y0] = worldToScreen(0, 0, cam, view)
    assert(y0 >= 60, `orbit 主链贴顶被裁切: view=${JSON.stringify(view)} screenY=${y0}`)
    assert(y0 < view.height - 60, `orbit 主链不应落出视口底部: view=${JSON.stringify(view)} screenY=${y0}`)
    assert(Math.abs(y0 - ORBIT_TOP_PAD) < 1e-6, `orbit 主链应位于距顶边 ORBIT_TOP_PAD 处，实际 ${y0}`)
    assert(Math.abs(x0 - view.width * 0.78) < 1e-6, `orbit 最新提交应位于视口 78% 处，实际 ${x0}`)
    const [, yLane1] = worldToScreen(0, ORBIT_SPACING.laneGap, cam, view)
    assert(yLane1 > y0 + 40 && yLane1 < view.height - 60, `orbit lane 1 应位于主链下方可视区内: lane1Y=${yLane1}`)
  }
  // 窗口高度 900→800、最大化（1440×860）等尺寸变化后主链屏幕 y 保持稳定且仍在 [60, height-60]
  const v0 = { width: 1200, height: 900 }
  const cam0 = orbitDefaultCamera(v0)
  const y0Base = worldToScreen(0, 0, cam0, v0)[1]
  for (const next of [{ width: 1200, height: 800 }, { width: 1440, height: 860 }, { width: 1000, height: 700 }]) {
    const cam1 = anchorCameraOnResize(cam0, v0, next)
    const [, y1] = worldToScreen(0, 0, cam1, next)
    assert(y1 >= 60 && y1 <= next.height - 60, `窗口 ${JSON.stringify(v0)}→${JSON.stringify(next)} 后主链屏幕 y=${y1} 漂出可视区`)
    assert(Math.abs(y1 - y0Base) < 1e-6, `resize 后主链应保持相对画布顶边偏移不变: ${y1} vs ${y0Base}`)
  }
  // 尺寸往返变化（最大化 → 还原）后相机应回到原位
  const v1 = { width: 1200, height: 800 }
  const camMax = anchorCameraOnResize(cam0, v0, v1)
  const camBack = anchorCameraOnResize(camMax, v1, v0)
  const [, yBack] = worldToScreen(0, 0, camBack, v0)
  assert(Math.abs(yBack - y0Base) < 1e-6, `尺寸往返变化后相机应回到原位: ${yBack} vs ${y0Base}`)
}

console.log(JSON.stringify({ ok: true, checks: 'strict-topology, virtual-nodes, zero-screen-shift, lane-hints, drag-offsets, linear-range, branch-switch-lanes, orbit-camera-framing, diff-hunks' }))
