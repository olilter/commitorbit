<template>
  <div ref="rootRef" class="dv-wrap" :class="{ compact }">
    <div v-if="loading" class="dv-state">正在计算行级 Diff…</div>
    <div v-else-if="error" class="dv-error">{{ error }}</div>
    <template v-else-if="diff">
      <template v-if="!compact">
        <div class="dv-toolbar">
          <div class="dv-summary">
            <span class="mono">{{ diff.totalFiles }} 个文件</span>
            <span class="dv-add mono">+{{ diff.additions }}</span>
            <span class="dv-del mono">-{{ diff.deletions }}</span>
          </div>
          <div class="spacer"></div>
          <button class="dv-mini" :disabled="!hasExpandable" @click="expandAll">展开</button>
          <button class="dv-mini" @click="collapseAll">折叠</button>
        </div>
        <div class="dv-range mono" :title="diff.baseLabel + ' → ' + diff.headLabel">
          {{ diff.baseLabel }} → {{ diff.headLabel }}
        </div>
      </template>

      <div v-if="diff.truncated" class="dv-notice">
        差异规模较大，部分文件正文已省略或截断（文件数与上方 +/- 行数统计来自 git numstat，保持准确；省略正文的小文件可在仓库内查看）。
      </div>
      <div v-if="!compact && expandNotice" class="dv-notice">{{ expandNotice }}</div>

      <details v-if="!compact && diff.untrackedFiles?.length" class="dv-untracked">
        <summary class="mono">未跟踪文件（{{ diff.untrackedFiles.length }}）— 尚未被 Git 跟踪，不计入行级 diff</summary>
        <div class="dv-untracked-list mono">
          <div v-for="p in diff.untrackedFiles" :key="p" class="dv-untracked-item">{{ p }}</div>
        </div>
      </details>

      <div v-if="!diff.files.length && !diff.untrackedFiles?.length" class="dv-empty">
        两侧相对共同祖先没有文本文件差异（可能是二进制或纯元数据变更）。
      </div>

      <div v-for="f in diff.files" :key="f.path" class="dv-file">
        <div v-if="!compact" class="dv-file-head" @click="toggleFile(f.path)">
          <Icon class="dv-caret" :name="expanded.has(f.path) ? 'chevron-down' : 'chevron-right'" :size="12" :stroke-width="2" />
          <span class="dv-tag" :class="'dvt-' + f.changeType.toLowerCase()">{{ changeTypeLabel(f.changeType) }}</span>
          <span class="dv-path mono" :title="f.oldPath ? f.oldPath + ' → ' + f.path : f.path">
            <template v-if="f.oldPath && f.oldPath !== f.path">{{ f.oldPath }} → </template>{{ f.path }}
          </span>
          <span class="dv-stats mono"><b class="dv-add">+{{ f.additions }}</b> <b class="dv-del">-{{ f.deletions }}</b></span>
        </div>
        <div v-else class="dv-compact-head mono" :title="'点击展开/折叠正文（约 ' + countLines(f.patch) + ' 行）'" @click="toggleFile(f.path)">
          <Icon class="dv-caret" :name="expanded.has(f.path) ? 'chevron-down' : 'chevron-right'" :size="12" :stroke-width="2" />
          {{ f.path }} <span class="dv-add">+{{ f.additions }}</span>/<span class="dv-del">-{{ f.deletions }}</span>
          <span v-if="!isExpanded(f) && !f.isBinary" class="dv-fold-hint">（点击展开正文）</span>
        </div>

        <div v-if="compact && !isExpanded(f) && !f.isBinary" class="dv-note-box dv-fold-box">
          为保证界面流畅，超过自动展开预算（{{ COMPACT_AUTO_MAX_LINES }} 行）的文件默认折叠。<button class="dv-mini" @click="toggleFile(f.path)">展开全文</button>
        </div>

        <div v-if="isExpanded(f)" class="dv-file-body">
          <div v-if="f.isBinary" class="dv-note-box mono">二进制文件差异（无法按文本行展示）</div>
          <div v-else-if="!f.patch && (f.additions || f.deletions)" class="dv-note-box">
            该文件补丁超出单次预览预算，已省略行级正文（统计 +{{ f.additions }} / -{{ f.deletions }} 仍为准确值）。
          </div>
          <div v-else-if="!hunksOf(f).length" class="dv-note-box">无文本行变化（可能是权限/模式或空文件变更）</div>
          <template v-else>
            <div v-for="(h, hi) in hunksOf(f)" :key="hi" class="dv-hunk-block">
              <div class="dv-hunk-bar mono">
                @@ -{{ h.oldStart }},{{ h.oldCount }} +{{ h.newStart }},{{ h.newCount }} @@<span v-if="h.section" class="dv-sec"> {{ h.section }}</span>
              </div>
              <div class="dv-hscroll">
                <table class="dv-table">
                  <tbody>
                    <tr
                      v-for="(ln, li) in h.lines"
                      :key="li"
                      class="dv-line"
                      :class="rowClass(ln)"
                    >
                      <td class="ln mono">{{ ln.oldLine ?? '' }}</td>
                      <td class="ln mono">{{ ln.newLine ?? '' }}</td>
                      <td class="sign mono">{{ ln.type === 'ADD' ? '+' : ln.type === 'DELETE' ? '-' : ln.type === 'META' ? '' : ' ' }}</td>
                      <td class="code mono">{{ ln.text }}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
            <div v-if="f.truncated" class="dv-note-box">此文件行级内容过长，已截断展示。</div>
          </template>
        </div>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { DiffFile, DiffJumpTarget, DiffResult } from '../core/types'
import { changeTypeLabel, parseUnifiedHunks, type DiffHunk, type DiffLine } from '../core/diff'
import Icon from './Icon.vue'

const props = defineProps<{
  diff: DiffResult | null
  loading?: boolean
  error?: string
  /** M4-B 紧凑模式：单文件直接展开正文并隐藏工具条 */
  compact?: boolean
  highlightOldRanges?: [number, number][]
  highlightNewRanges?: [number, number][]
  jumpTarget?: DiffJumpTarget | null
}>()

const rootRef = ref<HTMLDivElement | null>(null)
const COMPACT_AUTO_MAX_LINES = 4000

// WeakMap 以文件对象身份缓存解析结果，切换 diff 后旧对象被自然回收，不占长期内存
const hunkCache = new WeakMap<DiffFile, DiffHunk[]>()
const expanded = ref<Set<string>>(new Set())
const expandNotice = ref('')

const hasExpandable = computed(() =>
  (props.diff?.files || []).some(f => !f.isBinary && f.patch)
)

function hunksOf(f: DiffFile): DiffHunk[] {
  let h = hunkCache.get(f)
  if (!h) {
    h = parseUnifiedHunks(f.patch)
    hunkCache.set(f, h)
  }
  return h
}

function countLines(s: string): number {
  let n = 0
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++
  return n
}

function defaultExpanded(d: DiffResult | null): Set<string> {
  const set = new Set<string>()
  if (!d) return set
  // 紧凑模式单文件同样受行预算约束，防止 2MB 补丁一次性生成十几万行 DOM 卡死界面
  const perFileCap = props.compact ? COMPACT_AUTO_MAX_LINES : 2200
  let budget = props.compact ? COMPACT_AUTO_MAX_LINES : 2600
  let count = 0
  for (const f of d.files) {
    if (count >= (props.compact ? 2 : 12) || budget <= 0) break
    if (f.isBinary || !f.patch) continue
    const len = countLines(f.patch)
    // 第一个文件也必须检查硬上限（不再因 count > 0 条件绕过预算）
    if (len > perFileCap || len > budget) continue
    set.add(f.path)
    budget -= len
    count++
  }
  return set
}

watch(() => props.diff, (d) => {
  expanded.value = defaultExpanded(d)
  expandNotice.value = ''
}, { immediate: true })

function isExpanded(f: DiffFile): boolean {
  return expanded.value.has(f.path)
}

function inRanges(val: number | null, ranges?: [number, number][]): boolean {
  if (val === null || !ranges || !ranges.length) return false
  for (const [s, e] of ranges) if (val >= s && val <= e) return true
  return false
}

function isJumpLine(ln: DiffLine): boolean {
  const jt = props.jumpTarget
  if (!jt) return false
  const prefer = jt.prefer ?? (jt.newLine != null ? 'new' : 'old')
  if (prefer === 'new') return jt.newLine != null && ln.newLine === jt.newLine && ln.type !== 'DELETE'
  return jt.oldLine != null && ln.oldLine === jt.oldLine && ln.type !== 'ADD'
}

function rowClass(ln: DiffLine): Record<string, boolean> {
  const isNewHl = ln.type === 'ADD' && inRanges(ln.newLine, props.highlightNewRanges)
  const isOldHl = ln.type !== 'ADD' && inRanges(ln.oldLine, props.highlightOldRanges)
  return {
    'dl-add': ln.type === 'ADD',
    'dl-del': ln.type === 'DELETE',
    'dl-meta': ln.type === 'META',
    'dv-hl-new': isNewHl,
    'dv-hl-old': isOldHl,
    'dv-jump-row': isJumpLine(ln)
  }
}

watch(() => props.jumpTarget?.seq, async (seq) => {
  const jt = props.jumpTarget
  if (!seq || !jt || !props.diff) return
  // 先确保包含目标行的文件处于展开状态
  const next = new Set(expanded.value)
  for (const f of props.diff.files) {
    const hit = hunksOf(f).some(h => h.lines.some(ln => isJumpLine(ln)))
    if (hit) next.add(f.path)
  }
  expanded.value = next
  await nextTick()
  const el = rootRef.value?.querySelector('tr.dv-jump-row') as HTMLElement | null
  el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
})

function toggleFile(path: string) {
  const next = new Set(expanded.value)
  if (next.has(path)) next.delete(path)
  else next.add(path)
  expanded.value = next
}

function expandAll() {
  expandNotice.value = ''
  const next = new Set<string>()
  let budget = 9000
  let capped = false
  for (const f of props.diff?.files || []) {
    if (f.isBinary || !f.patch) continue
    const len = countLines(f.patch)
    if (budget <= 0 || (len > budget && next.size > 0)) { capped = true; continue }
    next.add(f.path)
    budget -= len
  }
  expanded.value = next
  if (capped) expandNotice.value = '为保证界面流畅，一次最多展开约 9000 行；其余大文件可点击文件头单独展开。'
}

function collapseAll() {
  expanded.value = new Set()
  expandNotice.value = ''
}
</script>

<style scoped>
.dv-wrap { display: flex; flex-direction: column; gap: var(--sp-3); margin-top: var(--sp-4); }
.spacer { flex: 1; }
.mono { font-family: var(--font-mono); }
.dv-state, .dv-empty {
  font-size: var(--fs-md); color: var(--text-tertiary); padding: var(--sp-4); border-radius: var(--r-sm);
  background: var(--bg-card); border: 1px solid var(--border);
}
.dv-error {
  font-size: var(--fs-md); color: var(--danger-text); background: var(--tint-danger); border: 1px solid var(--line-danger);
  padding: var(--sp-3) var(--sp-4); border-radius: var(--r-sm); word-break: break-word; line-height: 1.55;
}
.dv-toolbar { display: flex; align-items: center; gap: var(--sp-3); font-size: var(--fs-md); }
.dv-summary { display: flex; align-items: center; gap: var(--sp-3); color: var(--text-secondary); }
.dv-add { color: var(--diff-add); font-weight: 600; }
.dv-del { color: var(--danger); font-weight: 600; }
.dv-range {
  font-size: var(--fs-xs); color: var(--text-tertiary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dv-notice {
  font-size: var(--fs-xs); color: var(--warn); background: var(--tint-warn);
  border: 1px solid var(--line-warn); border-radius: var(--r-sm); padding: var(--sp-2) var(--sp-3); line-height: 1.55;
}
.dv-untracked { background: var(--bg-card); border: 1px solid var(--border); border-radius: var(--r-sm); font-size: var(--fs-xs); }
.dv-untracked summary { padding: var(--sp-2) var(--sp-3); cursor: pointer; color: var(--text-secondary); outline: none; }
.dv-untracked-list { max-height: 160px; overflow-y: auto; padding: 0 var(--sp-3) var(--sp-3); color: var(--text-tertiary); }
.dv-untracked-item { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; line-height: 1.6; }

.dv-file { border: 1px solid var(--border); border-radius: var(--r-sm); overflow: hidden; background: var(--bg-code); }
.dv-file-head {
  display: flex; align-items: center; gap: var(--sp-2); padding: var(--sp-2) var(--sp-3); background: var(--bg-card);
  cursor: pointer; user-select: none; font-size: var(--fs-sm); transition: background var(--dur) var(--ease);
}
.dv-file-head:hover { background: var(--bg-card-hover); }
.dv-caret { color: var(--text-muted); flex: none; }
.dv-tag { font-size: var(--fs-2xs); font-weight: 600; padding: 1px 5px; border-radius: var(--r-xs); flex: none; }
.dvt-add { background: rgba(74, 222, 128, 0.14); color: var(--diff-add); }
.dvt-modify { background: var(--tint-warn); color: var(--warn); }
.dvt-delete { background: rgba(248, 113, 113, 0.14); color: var(--danger); }
.dvt-rename, .dvt-copy { background: var(--tint-info); color: var(--info); }
.dv-path { color: var(--text-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; min-width: 0; }
.dv-stats { display: flex; gap: var(--sp-2); flex: none; font-size: var(--fs-xs); }

.dv-file-body { border-top: 1px solid var(--border); }
.dv-note-box { padding: var(--sp-3) var(--sp-4); font-size: var(--fs-xs); color: var(--text-tertiary); background: #10141c; }
.dv-hunk-block + .dv-hunk-block { border-top: 1px solid var(--border); }
.dv-hunk-bar {
  font-size: var(--fs-2xs); color: #8ab4f8; background: rgba(107, 143, 214, 0.09);
  padding: 3px var(--sp-3); overflow-x: auto; white-space: nowrap;
}
.dv-sec { color: var(--text-tertiary); }
.dv-hscroll { overflow-x: auto; contain: content; }
.dv-table { border-collapse: collapse; min-width: 100%; width: max-content; font-size: var(--fs-sm); line-height: 1.55; }
.dv-line td { padding: 0; vertical-align: top; }
.ln {
  width: 1px; min-width: 38px; padding: 0 7px !important; text-align: right; color: var(--text-muted);
  background: rgba(255, 255, 255, 0.02); user-select: none; font-size: var(--fs-2xs); border-right: 1px solid rgba(255, 255, 255, 0.03);
}
.sign { width: 18px; text-align: center; user-select: none; color: var(--text-tertiary); }
.code { white-space: pre; color: #d7e0ee; padding-right: var(--sp-4) !important; }
.dl-add { background: rgba(46, 160, 67, 0.14); }
.dl-add .ln { color: var(--diff-add); background: rgba(46, 160, 67, 0.18); }
.dl-add .sign, .dl-add .code { color: #a7f3c5; }
.dl-del { background: rgba(248, 81, 73, 0.13); }
.dl-del .ln { color: var(--danger); background: rgba(248, 81, 73, 0.17); }
.dl-del .sign, .dl-del .code { color: #ffc1bd; }
.dl-meta { background: rgba(255, 255, 255, 0.03); }
.dl-meta .code { color: var(--text-muted); font-style: italic; }
.dv-wrap.compact { margin-top: 0; gap: var(--sp-1); }
.dv-compact-head { padding: var(--sp-2) var(--sp-3); font-size: var(--fs-2xs); color: var(--text-tertiary); background: #131822; border-top: 1px solid var(--border); cursor: pointer; display: flex; align-items: center; gap: var(--sp-2); flex-wrap: wrap; }
.dv-compact-head:hover { background: #1a2130; color: var(--text-secondary); }
.dv-fold-hint { color: var(--accent-dim); font-size: var(--fs-2xs); }
.dv-fold-box { display: flex; align-items: center; justify-content: space-between; gap: var(--sp-3); }
.dv-line.dv-hl-old { box-shadow: inset 3px 0 0 var(--warn); }
.dv-line.dv-hl-old .code { background: rgba(251, 191, 36, 0.1); }
.dv-line.dv-hl-new { box-shadow: inset 3px 0 0 var(--accent); }
.dv-line.dv-hl-new .code { background: rgba(43, 184, 168, 0.14); }
.dv-line.dv-jump-row .code { outline: 1px solid rgba(248, 250, 252, 0.75); background: rgba(248, 250, 252, 0.12); }
</style>
