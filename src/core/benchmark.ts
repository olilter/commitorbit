import type { CompactCommit, RefInfo, RelationLink } from './types'

function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const AUTHORS = ['张伟', '李娜', '王强', '陈静', '刘洋', 'alice', 'bob', 'charlie', 'dave', '赵敏']
const FEATURES = ['login', 'payment', 'cart', 'auth', 'search', 'profile', 'gateway', 'cache', 'order', 'export', 'ui-theme', 'api-v2', 'jwt', 'upload']
const ACTIONS = [
  'feat: 实现模块核心逻辑', 'fix: 修复边界条件崩溃', 'refactor: 拆分复杂函数',
  'test: 补充单元测试覆盖', 'docs: 更新接口说明文档', 'perf: 优化查询性能',
  'chore: 升级构建依赖版本', 'style: 调整代码格式', 'fix: 处理空指针异常'
]

export interface BenchmarkDataset {
  commits: CompactCommit[]
  refs: RefInfo[]
  defaultBranch: string
  links: RelationLink[]
}

/** 生成严格拓扑排序（最新在前）的多分支 DAG，用于 10 万级压测与效果预览 */
export function generateBenchmark(count: number): BenchmarkDataset {
  const rand = mulberry32(20261230)
  let seq = 0
  const nextSha = () => {
    seq++
    let s = ''
    let x = seq >>> 0
    for (let i = 0; i < 10; i++) {
      x = Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) >>> 0
      s += x.toString(16).padStart(8, '0')
    }
    return s.slice(0, 40)
  }

  const chrono: CompactCommit[] = []
  interface BranchChain { tip: string; name: string; life: number; age: number }
  let mainTip = nextSha()
  chrono.push({ sha: mainTip, parents: [], author: AUTHORS[0], time: 1700000000, subject: 'chore: initial commit' })
  const open: BranchChain[] = []
  let branchId = 0
  const baseTime = 1700000000

  // 按时间正序构建，保证父提交严格早于子提交
  while (chrono.length < count) {
    const r = rand()
    if (open.length < 16 && r < 0.17) {
      const name = `${['feature', 'hotfix', 'release', 'fix'][branchId % 4]}/${FEATURES[branchId % FEATURES.length]}-${branchId}`
      branchId++
      open.push({ tip: mainTip, name, life: 10 + Math.floor(rand() * 110), age: 0 })
      continue
    }
    if (open.length > 0 && r < 0.76) {
      const idx = Math.floor(rand() * open.length)
      const b = open[idx]
      const sha = nextSha()
      chrono.push({ sha, parents: [b.tip], author: AUTHORS[branchId % AUTHORS.length], time: baseTime + chrono.length * 137, subject: `${ACTIONS[chrono.length % ACTIONS.length]} (${b.name.split('/')[0]})` })
      b.tip = sha
      b.age++
      if (b.age >= b.life && chrono.length + 2 < count) {
        const mSha = nextSha()
        chrono.push({ sha: mSha, parents: [mainTip, b.tip], author: AUTHORS[1], time: baseTime + chrono.length * 137, subject: `Merge branch '${b.name}' into main` })
        mainTip = mSha
        open.splice(idx, 1)
      }
      continue
    }
    const sha = nextSha()
    chrono.push({ sha, parents: [mainTip], author: AUTHORS[chrono.length % AUTHORS.length], time: baseTime + chrono.length * 137, subject: `${ACTIONS[chrono.length % ACTIONS.length]} · #${(10000 + chrono.length).toString(36)}` })
    mainTip = sha
  }

  const commits = chrono.reverse()

  const refs: RefInfo[] = [
    { name: 'main', fullName: 'refs/heads/main', sha: mainTip, kind: 'branch', isHead: true }
  ]
  const usedSha = new Set<string>([mainTip])
  const pushBranch = (name: string, sha: string) => {
    if (usedSha.has(sha)) return
    usedSha.add(sha)
    refs.push({ name, fullName: `refs/heads/${name}`, sha, kind: 'branch', isHead: false })
  }
  // 1) 当前仍未合并的活跃分支 → 指向各自分支链头
  for (const b of open) pushBranch(b.name, b.tip)
  // 2) 历史已合并分支 → 合并提交的第二个父即当时分支头，挑分布在整条时间轴上的作为保留分支标签
  let extra = 0
  const stride = Math.max(8, Math.floor(count / 900))
  for (let i = stride; i < commits.length && extra < 48; i += stride) {
    const c = commits[i]
    if (c.parents.length > 1) {
      pushBranch(`feature/${FEATURES[extra % FEATURES.length]}-${1000 + extra}`, c.parents[1])
      extra++
    }
  }

  // 主线里程碑标签
  let tagCount = 0
  const tagStep = Math.max(15, Math.floor(count / 90))
  for (let i = 0; i < commits.length && tagCount < 60; i += tagStep) {
    refs.push({ name: `v1.${tagCount}.0`, fullName: `refs/tags/v1.${tagCount}.0`, sha: commits[i].sha, kind: 'tag', isHead: false })
    tagCount++
  }

  // PR 评审弧：近期分支头 → main（及少量互审，含冲突态示例）
  const links: RelationLink[] = []
  const branchList = refs.filter(r => r.kind === 'branch' && r.name !== 'main')
  for (let i = 0; i < Math.min(10, branchList.length); i++) {
    const target = i % 4 === 3 ? branchList[(i + 1) % branchList.length]?.sha : mainTip
    links.push({
      sourceSha: branchList[i].sha,
      targetSha: target || mainTip,
      label: `PR #${128 - i}`,
      status: i % 5 === 4 ? 'conflict' : i % 2 === 0 ? 'reviewing' : 'open'
    })
  }

  return { commits, refs, defaultBranch: 'main', links }
}
