import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import type {
  CommitDetail,
  CommitDone,
  ConflictCommits,
  DiffResult,
  DivergenceResult,
  FileConflictSides,
  GraphPage,
  MergePreview,
  RefreshResult,
  RepoChangedPayload,
  RepoInfo,
  UndoEntry,
  UpdateResult,
  WorktreeChanges,
  WorktreeOverview
} from '../core/types'

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

// Rust 元组 (RepoInfo, GraphPage) 序列化为 JSON 数组 [info, page]
export async function openLocalRepository(path: string): Promise<[RepoInfo, GraphPage]> {
  return invoke<[RepoInfo, GraphPage]>('open_repository', { path })
}

export async function fetchGraphPage(path: string, cursor: string | null, limit = 400): Promise<GraphPage> {
  return invoke<GraphPage>('get_graph_page', { path, cursor, limit })
}

export async function fetchCommitDetail(path: string, sha: string): Promise<CommitDetail> {
  return invoke<CommitDetail>('get_commit_detail', { path, sha })
}

export async function refreshRepository(path: string, loadedShas: string[]): Promise<RefreshResult> {
  return invoke<RefreshResult>('refresh_repository', { path, loadedShas })
}

export async function fetchCommitDiff(path: string, sha: string): Promise<DiffResult> {
  return invoke<DiffResult>('get_commit_diff', { path, sha })
}

export async function compareCommits(
  path: string,
  base: string,
  head: string,
  threeDot = false
): Promise<DiffResult> {
  return invoke<DiffResult>('compare_commits', { path, base, head, threeDot })
}

export async function fetchWorktreeOverview(path: string): Promise<WorktreeOverview> {
  return invoke<WorktreeOverview>('get_worktree_overview', { path })
}

// ---------- M5 提交工作台 ----------

export async function fetchWorktreeChanges(path: string): Promise<WorktreeChanges> {
  return invoke<WorktreeChanges>('get_worktree_changes', { path })
}

export async function stagePaths(path: string, paths: string[]): Promise<UpdateResult> {
  return invoke<UpdateResult>('stage_paths', { path, paths })
}

export async function unstagePaths(path: string, paths: string[]): Promise<UpdateResult> {
  return invoke<UpdateResult>('unstage_paths', { path, paths })
}

export async function stageAllPaths(path: string): Promise<UpdateResult> {
  return invoke<UpdateResult>('stage_all', { path })
}

export async function unstageAllPaths(path: string): Promise<UpdateResult> {
  return invoke<UpdateResult>('unstage_all', { path })
}

export async function commitWorktree(path: string, message: string): Promise<CommitDone> {
  return invoke<CommitDone>('commit_worktree', { path, message })
}

export async function fetchWorktreeDiff(path: string, scope: 'all' | 'unstaged' | 'staged'): Promise<DiffResult> {
  return invoke<DiffResult>('get_worktree_diff', { path, scope })
}

export async function fetchStashDiff(path: string, sha: string): Promise<DiffResult> {
  return invoke<DiffResult>('get_stash_diff', { path, sha })
}

export async function previewMerge(path: string, target: string, source: string): Promise<MergePreview> {
  return invoke<MergePreview>('preview_merge', { path, target, source })
}

export async function stopRepositoryWatch(): Promise<void> {
  if (!isTauriRuntime()) return
  await invoke('stop_repository_watch')
}

export function listenRepoChanged(cb: (payload: RepoChangedPayload) => void): Promise<UnlistenFn> {
  return listen<RepoChangedPayload>('repo-changed', e => cb(e.payload))
}

/** 统一格式化后端 String 错误或结构化 OpsError 对象 */
export function formatIpcError(err: unknown): string {
  if (typeof err === 'string') return err
  if (err && typeof err === 'object') {
    const obj = err as Record<string, unknown>
    if (typeof obj.message === 'string') return obj.message
  }
  return String(err)
}

export function getOpsErrorCode(err: unknown): string {
  if (err && typeof err === 'object' && typeof (err as Record<string, unknown>).code === 'string') {
    return (err as Record<string, unknown>).code as string
  }
  return ''
}

export async function createBranch(
  path: string,
  name: string,
  startPoint: string | null,
  checkout: boolean
): Promise<RepoInfo> {
  return invoke<RepoInfo>('create_branch', { path, name, startPoint, checkout })
}

export async function switchBranch(path: string, name: string, detach = false): Promise<RepoInfo> {
  return invoke<RepoInfo>('switch_branch', { path, name, detach })
}

export async function createTag(
  path: string,
  name: string,
  targetSha: string,
  message?: string
): Promise<RepoInfo> {
  return invoke<RepoInfo>('create_tag', { path, name, targetSha, message: message ?? null })
}

/** 返回按栈顶在前排序的撤销记录（[0] 即下一次 undo_last 将撤销的操作） */
export async function listUndoStack(path: string): Promise<UndoEntry[]> {
  return invoke<UndoEntry[]>('list_undo_stack', { path })
}

export async function undoLast(path: string): Promise<RepoInfo> {
  return invoke<RepoInfo>('undo_last', { path })
}

export async function findConflictCommits(
  path: string,
  target: string,
  source: string,
  files: string[]
): Promise<ConflictCommits> {
  return invoke<ConflictCommits>('find_conflict_commits', { path, target, source, files })
}

export async function analyzeDivergence(path: string, a: string, b: string): Promise<DivergenceResult> {
  return invoke<DivergenceResult>('analyze_divergence', { path, a, b })
}

export async function getFileConflictSides(
  path: string,
  base: string | null,
  target: string,
  source: string,
  file: string
): Promise<FileConflictSides> {
  return invoke<FileConflictSides>('get_file_conflict_sides', { path, base, target, source, file })
}
