import { invoke } from '@tauri-apps/api/core'
import type { CommitDetail, GraphPage, RepoInfo } from '../core/types'

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

// Rust 元组 (RepoInfo, GraphPage) 序列化为 JSON 数组 [info, page]
export async function openLocalRepository(path: string): Promise<[RepoInfo, GraphPage]> {
  const res = await invoke<[RepoInfo, GraphPage]>('open_repository', { path })
  return res
}

export async function fetchGraphPage(path: string, cursor: string | null, limit = 400): Promise<GraphPage> {
  return invoke<GraphPage>('get_graph_page', { path, cursor, limit })
}

export async function fetchCommitDetail(path: string, sha: string): Promise<CommitDetail> {
  return invoke<CommitDetail>('get_commit_detail', { path, sha })
}
