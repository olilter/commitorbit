<template>
  <div class="dv-wrap">
    <div v-if="loading" class="dv-state">正在计算行级 Diff…</div>
    <div v-else-if="error" class="dv-error">{{ error }}</div>
    <template v-else-if="diff">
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

      <div v-if="diff.truncated" class="dv-notice">
        差异规模较大，已限制单次展示的文件数 / 正文字节预算；可折叠后逐个展开文件查看。
      </div>
      <div v-if="expandNotice" class="dv-notice">{{ expandNotice }}</div>

      <details v-if="diff.untrackedFiles?.length" class="dv-untracked">
        <summary class="mono">未跟踪文件（{{ diff.untrackedFiles.length }}）— 尚未被 Git 跟踪，不计入行级 diff</summary>
        <div class="dv-untracked-list mono">
          <div v-for="p in diff.untrackedFiles" :key="p" class="dv-untracked-item">{{ p }}</div>
        </div>
      </details>

      <div v-if="!diff.files.length && !diff.untrackedFiles?.length" class="dv-empty">
        两个对比目标没有文件差异（树内容完全一致）。
      </div>

      <div v-for="f in diff.files" :key="f.path" class="dv-file">
        <div class="dv-file-head" @click="toggleFile(f.path)">
          <span class="dv-caret mono">{{ expanded.has(f.path) ? '▾' : '▸' }}</span>
          <span class="dv-tag" :class="'dvt-' + f.changeType.toLowerCase()">{{ changeTypeLabel(f.changeType) }}</span>
          <span class="dv-path mono" :title="f.oldPath ? f.oldPath + ' → ' + f.path : f.path">
            <template v-if="f.oldPath && f.oldPath !== f.path">{{ f.oldPath }} → </template>{{ f.path }}
          </span>
          <span class="dv-stats mono"><b class="dv-add">+{{ f.additions }}</b> <b class="dv-del">-{{ f.deletions }}</b></span>
        </div>

        <div v-if="expanded.has(f.path)" class="dv-file-body">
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
                      :class="{ 'dl-add': ln.type === 'ADD', 'dl-del': ln.type === 'DELETE', 'dl-meta': ln.type === 'META' }"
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
import { computed, ref, watch } from 'vue'
import type { DiffFile, DiffResult } from '../core/types'
import { changeTypeLabel, parseUnifiedHunks, type DiffHunk } from '../core/diff'

const props = defineProps<{
  diff: DiffResult | null
  loading?: boolean
  error?: string
}>()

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
  let budget = 2600
  let count = 0
  for (const f of d.files) {
    if (count >= 12 || budget <= 0) break
    if (f.isBinary || !f.patch) continue
    const len = countLines(f.patch)
    if (count > 0 && len > budget) continue
    if (len > 2200 && count > 0) continue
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
.dv-wrap { display: flex; flex-direction: column; gap: 8px; margin-top: 10px; }
.spacer { flex: 1; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.dv-state, .dv-empty {
  font-size: 12px; color: #94a3b8; padding: 12px; border-radius: 6px; background: #141822; border: 1px solid #232a3a;
}
.dv-error {
  font-size: 12px; color: #fca5a5; background: rgba(248, 113, 113, 0.1); border: 1px solid rgba(248, 113, 113, 0.3);
  padding: 10px; border-radius: 6px; word-break: break-word; line-height: 1.5;
}
.dv-toolbar { display: flex; align-items: center; gap: 8px; font-size: 12px; }
.dv-summary { display: flex; align-items: center; gap: 8px; color: #cbd5e1; }
.dv-add { color: #4ade80; font-weight: 600; }
.dv-del { color: #f87171; font-weight: 600; }
.dv-mini {
  background: #1b2130; border: 1px solid #2d3648; color: #cbd5e1; border-radius: 4px;
  padding: 2px 8px; font-size: 11px; cursor: pointer;
}
.dv-mini:hover:not(:disabled) { border-color: #4b5b7a; background: #232b3d; }
.dv-mini:disabled { opacity: 0.45; cursor: not-allowed; }
.dv-range {
  font-size: 11px; color: #8b98ac; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dv-notice {
  font-size: 11px; color: #fbbf24; background: rgba(251, 191, 36, 0.08);
  border: 1px solid rgba(251, 191, 36, 0.22); border-radius: 5px; padding: 6px 8px; line-height: 1.5;
}
.dv-untracked { background: #141822; border: 1px solid #232a3a; border-radius: 6px; font-size: 11px; }
.dv-untracked summary { padding: 7px 9px; cursor: pointer; color: #cbd5e1; outline: none; }
.dv-untracked-list { max-height: 160px; overflow-y: auto; padding: 0 9px 8px; color: #94a3b8; }
.dv-untracked-item { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; line-height: 1.6; }

.dv-file { border: 1px solid #232a3a; border-radius: 7px; overflow: hidden; background: #0d1016; }
.dv-file-head {
  display: flex; align-items: center; gap: 6px; padding: 6px 8px; background: #151924;
  cursor: pointer; user-select: none; font-size: 11.5px;
}
.dv-file-head:hover { background: #1a2030; }
.dv-caret { color: #64748b; width: 11px; flex-shrink: 0; font-size: 11px; }
.dv-tag { font-size: 10px; font-weight: 600; padding: 1px 5px; border-radius: 3px; flex-shrink: 0; }
.dvt-add { background: rgba(74, 222, 128, 0.14); color: #4ade80; }
.dvt-modify { background: rgba(251, 191, 36, 0.14); color: #fbbf24; }
.dvt-delete { background: rgba(248, 113, 113, 0.14); color: #f87171; }
.dvt-rename, .dvt-copy { background: rgba(107, 143, 214, 0.18); color: #93b4f5; }
.dv-path { color: #dbe3ee; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; min-width: 0; }
.dv-stats { display: flex; gap: 5px; flex-shrink: 0; font-size: 11px; }

.dv-file-body { border-top: 1px solid #232a3a; }
.dv-note-box { padding: 8px 10px; font-size: 11px; color: #8b98ac; background: #10141c; }
.dv-hunk-block + .dv-hunk-block { border-top: 1px solid #232a3a; }
.dv-hunk-bar {
  font-size: 10.5px; color: #8ab4f8; background: rgba(107, 143, 214, 0.09);
  padding: 4px 8px; overflow-x: auto; white-space: nowrap;
}
.dv-sec { color: #94a3b8; }
.dv-hscroll { overflow-x: auto; contain: content; }
.dv-table { border-collapse: collapse; min-width: 100%; width: max-content; font-size: 11.5px; line-height: 1.5; }
.dv-line td { padding: 0; vertical-align: top; }
.ln {
  width: 1px; min-width: 38px; padding: 0 7px !important; text-align: right; color: #64748b;
  background: rgba(255, 255, 255, 0.02); user-select: none; font-size: 10.5px; border-right: 1px solid rgba(255,255,255,0.03);
}
.sign { width: 18px; text-align: center; user-select: none; color: #94a3b8; }
.code { white-space: pre; color: #d7e0ee; padding-right: 14px !important; }
.dl-add { background: rgba(46, 160, 67, 0.14); }
.dl-add .ln { color: #4ade80; background: rgba(46, 160, 67, 0.18); }
.dl-add .sign, .dl-add .code { color: #a7f3c5; }
.dl-del { background: rgba(248, 81, 73, 0.13); }
.dl-del .ln { color: #f87171; background: rgba(248, 81, 73, 0.17); }
.dl-del .sign, .dl-del .code { color: #ffc1bd; }
.dl-meta { background: rgba(255, 255, 255, 0.03); }
.dl-meta .code { color: #64748b; font-style: italic; }
</style>
