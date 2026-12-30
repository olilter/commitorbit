import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import type {
  CommitDetail,
  DiffResult,
  GraphPage,
  MergePreview,
  RefreshResult,
  RepoChangedPayload,
  RepoInfo,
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
