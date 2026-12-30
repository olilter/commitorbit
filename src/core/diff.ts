// 纯函数 unified diff 解析：把单文件 patch 文本解析成 hunk 与带行号的行结构
export type DiffLineKind = 'ADD' | 'DELETE' | 'CONTEXT' | 'META'

export interface DiffLine {
  type: DiffLineKind
  text: string
  oldLine: number | null
  newLine: number | null
}

export interface DiffHunk {
  header: string
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  section: string
  lines: DiffLine[]
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/

export function parseUnifiedHunks(patch: string): DiffHunk[] {
  const out: DiffHunk[] = []
  if (!patch) return out
  const lines = patch.split('\n')
  let cur: DiffHunk | null = null
  let oldLn = 0
  let newLn = 0

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (line.startsWith('@@ ')) {
      const m = HUNK_RE.exec(line)
      if (m) {
        oldLn = Number(m[1])
        newLn = Number(m[3])
        cur = {
          header: line,
          oldStart: Number(m[1]),
          oldCount: m[2] === undefined ? 1 : Number(m[2]),
          newStart: Number(m[3]),
          newCount: m[4] === undefined ? 1 : Number(m[4]),
          section: (m[5] || '').trim(),
          lines: []
        }
        out.push(cur)
        continue
      }
    }
    if (!cur) continue
    if (line === '' && i === lines.length - 1) continue

    if (line.startsWith('+')) {
      cur.lines.push({ type: 'ADD', text: line.slice(1), oldLine: null, newLine: newLn++ })
    } else if (line.startsWith('-')) {
      cur.lines.push({ type: 'DELETE', text: line.slice(1), oldLine: oldLn++, newLine: null })
    } else if (line.startsWith('\\')) {
      cur.lines.push({ type: 'META', text: '（该行末尾无换行符）', oldLine: null, newLine: null })
    } else {
      // 上下文行（标准前缀空格；空字符串兜底为空白上下文）
      cur.lines.push({
        type: 'CONTEXT',
        text: line.length > 0 ? line.slice(1) : '',
        oldLine: oldLn++,
        newLine: newLn++
      })
    }
  }
  return out
}

export function changeTypeLabel(t: string): string {
  switch (t) {
    case 'ADD': return '新增'
    case 'DELETE': return '删除'
    case 'MODIFY': return '修改'
    case 'RENAME': return '重命名'
    case 'COPY': return '复制'
    default: return t
  }
}
