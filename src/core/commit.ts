import type { WorktreeChange } from './types'

/** 文件列表最多直接渲染的行数（与 DiffViewer 折叠预算一致，避免大工作区 DOM 膨胀） */
export const COMMIT_MAX_ROWS = 200
/** 提交信息上限（与后端 MAX_COMMIT_MESSAGE_CHARS 对齐） */
export const COMMIT_MESSAGE_MAX_CHARS = 4000

/**
 * porcelain v1 XY 中 X 非空格且非 '?' / '!' 即表示该条目存在已暂存内容。
 * `??` 未跟踪与 `!!` 忽略项都不算已暂存。
 */
export function isStagedChange(e: WorktreeChange): boolean {
  return e.indexStatus !== ' ' && e.indexStatus !== '?' && e.indexStatus !== '!'
}

function statusGlyph(code: string): string {
  switch (code) {
    case 'A': return '新增'
    case 'M': return '修改'
    case 'D': return '删除'
    case 'R': return '重命名'
    case 'C': return '复制'
    case 'T': return '类型变更'
    case 'U': return '冲突'
    case '?': return '未跟踪'
    default: return code.trim() || '变化'
  }
}

/** 状态徽标文案：如「暂存:修改」「未跟踪」「暂存:新增 · 工作区:修改」 */
export function changeStatusText(e: WorktreeChange): string {
  const x = e.indexStatus
  const y = e.worktreeStatus
  if (x === '?' && y === '?') return '未跟踪'
  if (x === '!' && y === '!') return '已忽略'
  const parts: string[] = []
  if (x !== ' ') parts.push(`暂存:${statusGlyph(x)}`)
  if (y !== ' ') parts.push(`工作区:${statusGlyph(y)}`)
  return parts.join(' · ') || '变化'
}

export type ChangeTone = 'untracked' | 'staged' | 'partial' | 'unstaged'

export function changeStatusTone(e: WorktreeChange): ChangeTone {
  if (e.indexStatus === '?' && e.worktreeStatus === '?') return 'untracked'
  const staged = isStagedChange(e)
  const wtDirty = e.worktreeStatus !== ' '
  if (staged && wtDirty) return 'partial'
  if (staged) return 'staged'
  return 'unstaged'
}

/** 截取列表前 limit 行，返回可见条目与折叠数量 */
export function splitVisibleEntries(entries: WorktreeChange[], limit = COMMIT_MAX_ROWS): {
  visible: WorktreeChange[]
  hiddenCount: number
} {
  if (entries.length <= limit) return { visible: entries, hiddenCount: 0 }
  return { visible: entries.slice(0, limit), hiddenCount: entries.length - limit }
}

/** 提交信息前端校验（返回空字符串表示通过） */
export function validateCommitMessage(message: string): string {
  const trimmed = message.trim()
  if (!trimmed) return '请输入提交信息'
  if (message.includes('\0') || Array.from(message).length > COMMIT_MESSAGE_MAX_CHARS) {
    return `提交信息过长（上限 ${COMMIT_MESSAGE_MAX_CHARS} 字符）或包含非法字符`
  }
  return ''
}
