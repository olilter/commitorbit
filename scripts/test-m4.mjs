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

console.log(JSON.stringify({ ok: true, suite: 'test:m4', cases: 8 }))
