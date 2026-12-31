export interface RefInfo {
  name: string
  fullName: string
  sha: string
  kind: 'branch' | 'remote' | 'tag' | 'stash'
  isHead: boolean
}

export interface StashInfo {
  index: number
  selector: string
  virtualSha: string
  oid: string
  baseSha: string | null
  message: string
  time: number
}

export interface CompactCommit {
  sha: string
  parents: string[]
  author: string
  time: number // unix seconds
  subject: string
  refs?: string[]
  virtual?: 'worktree' | 'stash'
}

export interface GraphPage {
  commits: CompactCommit[]
  nextCursor: string | null
  hasMore: boolean
}

export interface RepoInfo {
  path: string
  gitDir: string
  headSha: string | null
  headBranch: string | null
  defaultBranch: string
  refs: RefInfo[]
  stashes: StashInfo[]
}

export interface FileChange {
  path: string
  changeType: string
  additions: number
  deletions: number
}

export interface CommitDetail {
  sha: string
  parents: string[]
  author: string
  email: string
  time: number
  message: string
  files: FileChange[]
}

export interface RelationLink {
  sourceSha: string
  targetSha: string
  label: string
  status: 'open' | 'reviewing' | 'conflict' | 'clean'
  kind?: 'compare' | 'merge' | 'pr'
  conflictFiles?: string[]
  detailHint?: string
}

export interface DiffFile {
  path: string
  oldPath: string | null
  changeType: string
  additions: number
  deletions: number
  isBinary: boolean
  patch: string
  truncated: boolean
}

export interface DiffResult {
  files: DiffFile[]
  totalFiles: number
  additions: number
  deletions: number
  truncated: boolean
  baseLabel: string
  headLabel: string
  mergeBase: string | null
  untrackedFiles: string[]
}

export interface WorktreeOverview {
  hasChanges: boolean
  staged: number
  unstaged: number
  untracked: number
  untrackedPaths: string[]
  /** status 输出超过 4MiB 被截断：此时各计数仅为已统计部分的下限，UI 需提示「已截断」 */
  truncated?: boolean
}

export interface WorktreeChanges {
  entries: WorktreeChange[]
  /** status 输出超过 4MiB 被截断：列表仅为部分结果 */
  truncated: boolean
  /** 空仓库（尚无任何提交）：首次提交与取消暂存走特殊语义 */
  headUnborn: boolean
  /**
   * 暂存区有改动的文件数（后端统计）：截断时由 git diff --cached 精确计算，
   * 不随 entries 列表截断而缩水；旧数据/测试 mock 缺失时前端回退为按 entries 统计
   */
  stagedCount?: number
}

export interface WorktreeChange {
  path: string
  oldPath: string | null
  /** porcelain v1 XY 的 X（暂存区状态字符，' ' 表示无暂存变化） */
  indexStatus: string
  /** porcelain v1 XY 的 Y（工作区状态字符） */
  worktreeStatus: string
}

export interface UpdateResult {
  info: RepoInfo
  changes: WorktreeChanges
}

export interface CommitDone {
  info: RepoInfo
  oid: string
  subject: string
  files: number
  insertions: number
  deletions: number
  /** 提交后检测到外部并发修改 HEAD/分支时给出说明（此时未登记撤销条目） */
  note?: string | null
}

export interface MergePreview {
  clean: boolean
  alreadyUpToDate: boolean
  conflictCount: number
  conflictFiles: string[]
  sourceSha: string
  targetSha: string
  mergeBase: string | null
  /** 预检输出超过 4MiB 被截断（或预检超时保守降级）：此时 clean 必为 false，前端提示结果不完整 */
  truncated?: boolean
  /** R7-1：预检超时降级说明；存在时表示结果保守按「存在冲突」处理且 conflictFiles 不可用（clean 必为 false） */
  note?: string | null
}

export interface RefreshResult {
  info: RepoInfo
  added: CompactCommit[]
  headPage: GraphPage
  totalCount: number
  historyRewritten: boolean
  addedTruncated?: boolean
  /** 截断前真实新增提交总数（added 数组上限 2000）；addedTotal > 0 且 !addedIsPrefix 时 headPage 为一致前缀切片 */
  addedTotal?: number
  /** R4-1：added 未截断且恰好是新 order 前缀（未与未加载旧历史交错）时为 true，前端可增量前插 added 并偏移游标 added.length */
  addedIsPrefix?: boolean
}

export interface RepoChangedPayload {
  path: string
  gitDir: string
}

export interface OpsErrorPayload {
  code: string
  message: string
  files?: string[]
  stderr?: string | null
}

export interface RefSnapshot {
  refFullName: string
  oldOid: string | null
  newOid: string | null
}

export interface UndoEntry {
  id: number
  label: string
  kind: string
  prevHeadRef: string | null
  prevHeadOid: string | null
  expectedHeadRef?: string | null
  expectedHeadOid?: string | null
  changes: RefSnapshot[]
  createdAt: number
}

export interface ConflictCommits {
  mergeBase: string
  sourceShas: string[]
  targetShas: string[]
}

export interface DivergenceResult {
  aSha: string
  bSha: string
  mergeBaseSha: string | null
  mergeBaseSubject: string
  /** A（第 1 个参数）自 merge-base 以来的独有提交 SHA */
  aheadShas: string[]
  /** B（第 2 个参数）自 merge-base 以来的独有提交 SHA */
  behindShas: string[]
  aheadCount: number
  behindCount: number
  listTruncated: boolean
}

export interface SideFileDiff {
  sha: string
  patch: string
  additions: number
  deletions: number
  isBinary: boolean
  truncated: boolean
  changeType: string
  oldPath: string | null
}

export interface FileConflictSides {
  file: string
  mergeBase: string
  targetSha: string
  sourceSha: string
  targetSide: SideFileDiff
  sourceSide: SideFileDiff
}

export interface DiffJumpTarget {
  oldLine?: number | null
  newLine?: number | null
  /** 指定优先匹配新行号还是旧行号，避免 oldLine 命中上下文/删除行导致定位偏移 */
  prefer?: 'new' | 'old'
  seq: number
}
