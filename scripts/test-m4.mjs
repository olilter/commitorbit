// M4 纯前端不变量测试：冲突行级区间重叠算法（M4-B 核心纯函数）
const { analyzeConflictOverlap, extractEditGroups } = await import('../src/core/conflict.ts')

function assert(cond, msg) {
  if (!cond) {
    console.error('ASSERT FAILED:', msg)
    process.exit(1)
  }
}

// 1) 同一区间两侧重叠修改：校验行号区间、+/- 行数与中文模板
{
  const target = [
    '@@ -10,4 +10,5 @@',
    ' ctx10',
    '-old11',
    '-old12',
    '+t11',
    '+t12',
    '+t12b',
    ' ctx13'
  ].join('\n')
  const source = [
    '@@ -11,4 +11,4 @@',
    '-old11',
    '+s11',
    ' ctx12',
    ' ctx13',
    '-old14',
    '+s14'
  ].join('\n')
  const r = analyzeConflictOverlap('a.txt', target, source, { targetLabel: 'main', sourceLabel: 'dev' })
  assert(r.overlapCount === 1, `case1 预期 1 处重叠，实际 ${r.overlapCount}`)
  assert(r.verdict === 'conflict-overlap', 'case1 verdict 应为 conflict-overlap')
  const ov = r.overlaps[0]
  assert(ov.baseStart === 11 && ov.baseEnd === 12, `case1 区间应为 11..12，实际 ${ov.baseStart}..${ov.baseEnd}`)
  assert(ov.targetAdd === 3 && ov.targetDel === 2 && ov.sourceAdd === 1 && ov.sourceDel === 1, 'case1 增删统计不符')
  assert(ov.summary.includes('第 11–12 行') && ov.summary.includes('+3/-2') && ov.summary.includes('+1/-1'), `case1 summary 不符: ${ov.summary}`)
  assert(r.targetHighlight.newRanges.some(([s, e]) => s <= 11 && e >= 13), 'case1 目标侧高亮区间缺失')
}

// 2) 相距较远的两侧修改：不算重叠
{
  const target = '@@ -2,1 +2,1 @@\n-old2\n+newT2\n'
  const source = '@@ -20,1 +20,1 @@\n-old20\n+newS20\n'
  const r = analyzeConflictOverlap('b.txt', target, source)
  assert(r.overlapCount === 0 && r.adjacentCount === 0 && r.verdict === 'no-overlap', 'case2 不相交区间不应判重叠')
}

// 3) 同一位置纯插入 → 重叠；不同位置纯插入 → 不重叠
{
  const t = '@@ -5,2 +5,3 @@\n ctx5\n+insT\n ctx6\n'
  const sSame = '@@ -5,2 +5,4 @@\n ctx5\n+insS1\n+insS2\n ctx6\n'
  const rSame = analyzeConflictOverlap('c.txt', t, sSame)
  assert(rSame.overlapCount === 1 && rSame.overlaps[0].pureInsertPoint, 'case3 同点插入应判纯插入点重叠')
  assert(rSame.overlaps[0].targetAdd === 1 && rSame.overlaps[0].sourceAdd === 2, 'case3 插入行数统计不符')
  assert(rSame.overlaps[0].summary.includes('第 5 行之后'), `case3 summary 不符: ${rSame.overlaps[0].summary}`)

  const sDiff = '@@ -8,2 +8,4 @@\n ctx8\n+s8\n+s9\n ctx9\n'
  const rDiff = analyzeConflictOverlap('c.txt', t, sDiff)
  assert(rDiff.overlapCount === 0, 'case3 不同位置纯插入不应重叠')
}

// 4) 一侧删除一段区间、另一侧在该区间内部纯插入 → 重叠
{
  const t = '@@ -9,6 +9,3 @@\n ctx9\n-o10\n-o11\n-o12\n ctx13\n ctx14\n'
  const s = '@@ -10,3 +10,5 @@\n ctx10\n ctx11\n+newA\n+newB\n ctx12\n'
  const r = analyzeConflictOverlap('d.txt', t, s)
  assert(r.overlapCount === 1, `case4 删除区内插入应判重叠: ${r.verdict}`)
  assert(r.overlaps[0].baseStart === 10 && r.overlaps[0].baseEnd === 12, 'case4 重叠区间应为 10..12')
  assert(r.overlaps[0].targetDel === 3 && r.overlaps[0].sourceAdd === 2 && r.overlaps[0].sourceDel === 0, 'case4 增删统计错误')
}

// 5) 纯插入贴在修改区间紧邻边界（p = s - 1）→ adjacent，不计强重叠
{
  const t = '@@ -10,3 +10,2 @@\n-o10\n-o11\n+t10\n ctx12\n'
  const s = '@@ -8,3 +8,4 @@\n ctx8\n ctx9\n+after9\n ctx10\n'
  const r = analyzeConflictOverlap('e.txt', t, s)
  assert(r.overlapCount === 0 && r.adjacentCount === 1 && r.verdict === 'only-adjacent', `case5 预期紧邻提示: ${JSON.stringify(r)}`)
}

// 6) 传递重叠合并去重：一侧一个大块与另一侧两个小块相交，合并为一个簇且大块增删只算一次
{
  const tLines = ['@@ -10,8 +10,7 @@']
  for (let i = 10; i <= 17; i++) tLines.push(`-L${i}`)
  for (let i = 0; i < 7; i++) tLines.push(`+T${i}`)
  // 替换后 ctx 行来分隔源侧两个块：上面把 10..17 全删了，改用精确分开的 target 块 10..15
  const target = ['@@ -10,8 +10,7 @@']
  for (let i = 10; i <= 15; i++) target.push(`-Told${i}`)
  for (let i = 0; i < 6; i++) target.push(`+Tnew${i}`)
  target.push(' ctx16', ' ctx17')
  // oldCount: 6 删除 + 2 ctx = 8；newCount: 6 新增 + 2 ctx = 8 -> 修正 header
  target[0] = '@@ -10,8 +10,8 @@'

  const source = [
    '@@ -10,6 +10,6 @@',
    '-S10', '+Sn10',
    ' ctx11',
    ' ctx12',
    ' ctx13',
    '-S14', '+Sn14',
    ' ctx15'
  ].join('\n')
  void tLines
  const r = analyzeConflictOverlap('f.txt', target.join('\n'), source)
  assert(r.overlapCount === 1, `case6 传递相交应合并为 1 个冲突簇，实际 ${r.overlapCount}`)
  const ov = r.overlaps[0]
  assert(ov.baseStart === 10 && ov.baseEnd === 15, `case6 合并区间应 10..15，实际 ${ov.baseStart}..${ov.baseEnd}`)
  assert(ov.targetGroups.length === 1 && ov.sourceGroups.length === 2, 'case6 涉及编辑组数错误')
  assert(ov.targetAdd === 6 && ov.targetDel === 6, `case6 目标增删不得因传递相交重复计数: +${ov.targetAdd}/-${ov.targetDel}`)
  assert(ov.sourceAdd === 2 && ov.sourceDel === 2, 'case6 源侧增删统计不符')
}

// 7) 多 hunk 纯插入在第 0 行（文件开头）与 approxMergedLine 有效性
{
  const t = '@@ -0,0 +1,2 @@\n+firstA\n+firstB\n'
  const s = '@@ -1,2 +1,3 @@\n ctx1\n+after1\n ctx2\n'
  const groupsT = extractEditGroups(t)
  assert(groupsT.length === 1 && groupsT[0].pureInsert && groupsT[0].insertAfter === 0, `case7 文件头插入识别失败: ${JSON.stringify(groupsT)}`)
  const r = analyzeConflictOverlap('g.txt', t, s)
  assert(r.overlapCount === 0, 'case7 第 0 行后插入与第 1 行后插入不是同一点')
}

// 8) 空 patch（无文本行改动）
{
  const r = analyzeConflictOverlap('h.bin', '', '')
  assert(r.verdict === 'no-edits' && r.overlapCount === 0, 'case8 空 patch 应返回 no-edits')
}

// 9) P1-2 回归：约 586KB+ 的 20 万行纯删除补丁与 20 万行纯新增补丁不得抛 RangeError 栈溢出
{
  const n = 200000
  const parts = [`@@ -1,${n} +0,0 @@`]
  for (let i = 1; i <= n; i++) parts.push(`-r${i}`)
  const bigDel = parts.join('\n') + '\n'
  assert(bigDel.length < 2 * 1024 * 1024, `case9 测试补丁应小于后端 2MB 截断阈值，实际 ${bigDel.length}`)
  const t0 = performance.now()
  const rDel = analyzeConflictOverlap('big-del.txt', bigDel, '@@ -2,2 +2,2 @@\n-ctx2\n+new2\n ctx3\n')
  const msDel = performance.now() - t0
  assert(rDel.sourceDels === n || rDel.targetDels === n, `case9 20 万删除行统计须准确，实际 targetDel=${rDel.targetDels} sourceDel=${rDel.sourceDels}`)
  assert(rDel.overlapCount >= 1, 'case9 删除区间 [1..200000] 与对侧修改应检出重叠')
  // 纯新增交错块同样不能 Math.min/max 展开溢出
  const insParts = [`@@ -0,0 +1,${n} @@`]
  for (let i = 1; i <= n; i++) insParts.push(`+r${i}`)
  const rIns = analyzeConflictOverlap('big-ins.txt', insParts.join('\n'), '@@ -0,0 +1,1 @@\n+other\n')
  assert(rIns.targetAdds === n, `case9 20 万新增行统计须准确，实际 ${rIns.targetAdds}`)
  assert(msDel < 1500, `case9 20 万行删除分析耗时应远低于阈值，实际 ${msDel.toFixed(1)}ms`)
}

// 10) P1-3 回归：目标侧隔行插入 + 源侧大段删除的密集交错块（原 1107ms 卡主线程场景）应快速完成
{
  const n = 20000
  const tParts = ['@@ -1,20000 +1,30000 @@']
  const sParts = ['@@ -1,20000 +1,1 @@']
  for (let i = 1; i <= n; i++) {
    tParts.push(` ctx${i}`)
    if (i < n) { tParts.push(`+ins-t-${i}`); tParts.push(` ctx${i}`) }
    sParts.push(`-del-s-${i}`)
  }
  // 注意上面 tParts 同一 ctx 行号重复不代表真实 hunk 编号，用连续原文件行号构造交错场景
  const tClean = ['@@ -1,20000 +1,30000 @@']
  for (let i = 1; i <= n; i++) {
    tClean.push(` ctx${i}`)
    tClean.push(`+ins-${i}`)
  }
  void tParts
  const t0 = performance.now()
  const r = analyzeConflictOverlap('dense.txt', tClean.join('\n') + '\n', sParts.join('\n') + '\n')
  const ms = performance.now() - t0
  assert(r.sourceEditGroupCount >= 1, 'case10 源侧有大段删除')
  assert(ms < 600, `case10 密集交错块分析耗时应 < 600ms（原平方算法需 1.1s+），实际 ${ms.toFixed(1)}ms`)
}

// 11) 输入规模护栏与计算预算护栏：触发时显式降级 degraded=true 并给出解释文案
{
  const small = '@@ -10,2 +10,2 @@\n-old10\n+t10\n ctx11\n'
  const rLines = analyzeConflictOverlap('guard.txt', small, small, { limits: { maxTotalDiffLines: 1 } })
  assert(rLines.degraded === true && rLines.headline.includes('补丁规模过大'), 'case11 行数护栏应触发降级')
  // 高度重叠包络 + 极小预算 → 扫描预算超限降级
  const mkDense = (prefix) => {
    const arr = ['@@ -1,2000 +1,2000 @@']
    for (let i = 1; i <= 2000; i++) {
      arr.push(i % 2 === 0 ? `-a${i}` : ` ctx${i}`)
      if (i % 2 === 0) arr.push(`+${prefix}${i}`)
    }
    return arr.join('\n')
  }
  const rBudget = analyzeConflictOverlap('budget.txt', mkDense('t'), mkDense('s'), { limits: { maxWorkSteps: 5000 } })
  assert(rBudget.degraded === true, 'case11 计算预算护栏超限时必须降级而非长时间运算')
}

console.log(JSON.stringify({ ok: true, suite: 'test:m4', cases: 11 }))
