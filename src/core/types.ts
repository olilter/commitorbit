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
}

export interface MergePreview {
  clean: boolean
  alreadyUpToDate: boolean
  conflictCount: number
  conflictFiles: string[]
  sourceSha: string
  targetSha: string
  mergeBase: string | null
}

export interface RefreshResult {
  info: RepoInfo
  added: CompactCommit[]
  headPage: GraphPage
  totalCount: number
  historyRewritten: boolean
}

export interface RepoChangedPayload {
  path: string
  gitDir: string
}
