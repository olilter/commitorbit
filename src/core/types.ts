export interface RefInfo {
  name: string
  fullName: string
  sha: string
  kind: 'branch' | 'remote' | 'tag' | 'stash'
  isHead: boolean
}

export interface CompactCommit {
  sha: string
  parents: string[]
  author: string
  time: number // unix seconds
  subject: string
  refs?: string[]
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
  status: 'open' | 'reviewing' | 'conflict'
}
