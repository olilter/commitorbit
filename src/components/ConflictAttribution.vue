<template>
  <div class="fc-card">
    <div class="fc-head">
      <span class="fc-title">冲突行级归因（哪几行撞车了）</span>
      <div class="fc-spacer"></div>
      <button class="fc-btn icon-only" title="关闭冲突行级归因面板" aria-label="关闭冲突行级归因" @click="store.closeFileConflictAttribution()"><Icon name="close" :size="13" /></button>
    </div>

    <div class="fc-file mono" :title="sides?.file || ''">{{ sides?.file || store.fileConflictError }}</div>

    <div v-if="store.fileConflictLoading" class="fc-loading">正在分别计算目标分支 / 源分支相对共同祖先的行级改动…</div>
    <div v-if="store.fileConflictError" class="fc-error">{{ store.fileConflictError }}</div>

    <template v-if="sides && analysis && !store.fileConflictLoading">
      <div class="fc-base-line mono">
        对比基准 merge-base: <b>{{ sides.mergeBase.slice(0, 8) }}</b>
      </div>

      <div class="fc-banner" :class="analysis.degraded ? 'degraded' : analysis.verdict">{{ analysis.headline }}</div>
      <div class="fc-verdict-note">说明：行级归因用于解释「两边各改了哪几行」，不能替代合并预检；最终是否冲突请以「合并预检（git merge-tree）」结果为准。</div>

      <!-- 强重叠区间列表 -->
      <div v-if="analysis.overlaps.length" class="fc-ov-list">
        <div v-for="(ov, idx) in analysis.overlaps" :key="idx" class="fc-ov-item">
          <div class="fc-ov-top">
            <span class="fc-ov-no mono">#{{ idx + 1 }}</span>
            <span class="fc-ov-range mono">
              {{ ov.pureInsertPoint ? `原文件第 ${ov.baseStart} 行后插入` : `原文件第 ${ov.baseStart}${ov.baseEnd !== ov.baseStart ? '–' + ov.baseEnd : ''} 行` }}
            </span>
            <span v-if="ov.approxMergedLine !== null" class="fc-approx" title="按两侧前置改动的净增删行数近似推算的合并后位置">估算合并后 ≈ 第 {{ ov.approxMergedLine }} 行</span>
          </div>
          <div class="fc-ov-summary">{{ ov.summary }}</div>
          <div class="fc-ov-btns">
            <button class="fc-btn hl-t" :disabled="!ov.targetNewRange && ov.targetDel === 0" @click="jumpSide('target', ov)">跳到目标侧对应行</button>
            <button class="fc-btn hl-s" :disabled="!ov.sourceNewRange && ov.sourceDel === 0" @click="jumpSide('source', ov)">跳到源侧对应行</button>
          </div>
        </div>
      </div>

      <!-- 紧邻提示 -->
      <details v-if="analysis.adjacent.length" class="fc-adj-details">
        <summary>查看 {{ analysis.adjacentCount }} 条紧邻边界提示（未直接重叠原行区间）</summary>
        <div v-for="(ad, i) in analysis.adjacent" :key="'ad-' + i" class="fc-adj-item">{{ ad.summary }}</div>
      </details>

      <div v-if="sides.targetSide.truncated || sides.sourceSide.truncated" class="fc-warn">
        单侧补丁超过 2MB 预览上限已截断，区间统计仅覆盖已返回部分。
      </div>

      <!-- 双栏并排 DiffViewer -->
      <div class="fc-cols">
        <div class="fc-col">
          <div class="fc-col-head t">
            <span class="fc-col-name" :title="analysis.targetLabel">目标分支：{{ analysis.targetLabel }}</span>
            <span class="mono fc-col-stat">+{{ analysis.targetAdds }}/-{{ analysis.targetDels }}</span>
          </div>
          <DiffViewer
            :diff="targetDiff"
            compact
            :highlight-old-ranges="analysis.targetHighlight.oldRanges"
            :highlight-new-ranges="analysis.targetHighlight.newRanges"
            :jump-target="targetJump"
          />
        </div>
        <div class="fc-col">
          <div class="fc-col-head s">
            <span class="fc-col-name" :title="analysis.sourceLabel">源分支：{{ analysis.sourceLabel }}</span>
            <span class="mono fc-col-stat">+{{ analysis.sourceAdds }}/-{{ analysis.sourceDels }}</span>
          </div>
          <DiffViewer
            :diff="sourceDiff"
            compact
            :highlight-old-ranges="analysis.sourceHighlight.oldRanges"
            :highlight-new-ranges="analysis.sourceHighlight.newRanges"
            :jump-target="sourceJump"
          />
        </div>
      </div>
      <div class="fc-foot-tip">两栏展示的都是「相对共同祖先各自改了什么」（不是合并结果）。青色左线框=重叠区间新增行，琥珀左线框=重叠区间删除/上下文基准行；白框行=点击定位的目标代码行。</div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useGraphStore } from '../stores/graph'
import type { DiffJumpTarget, SideFileDiff } from '../core/types'
import type { OverlapItem } from '../core/conflict'
import DiffViewer from './DiffViewer.vue'
import Icon from './Icon.vue'

const store = useGraphStore()

const sides = computed(() => store.fileConflictSides)
const analysis = computed(() => store.fileConflictAnalysis)

const targetJump = ref<DiffJumpTarget | null>(null)
const sourceJump = ref<DiffJumpTarget | null>(null)
let jumpSeq = 0

watch(() => store.fileConflictSeqToken, () => {
  targetJump.value = null
  sourceJump.value = null
})

function jumpSide(side: 'target' | 'source', ov: OverlapItem) {
  const range = side === 'target' ? ov.targetNewRange : ov.sourceNewRange
  // P2-10：只传目标侧的新行号（优先）或纯删除时的旧行号，避免新旧行号同时匹配到不同行导致滚动偏移
  const jt: DiffJumpTarget = range
    ? { newLine: range[0], oldLine: null, prefer: 'new', seq: ++jumpSeq }
    : { newLine: null, oldLine: ov.baseStart, prefer: 'old', seq: ++jumpSeq }
  if (side === 'target') targetJump.value = jt
  else sourceJump.value = jt
}

function toDiffResult(side: SideFileDiff, baseLabel: string, headLabel: string, mergeBase: string, file: string) {
  return {
    files: [{
      path: file,
      oldPath: side.oldPath,
      changeType: side.changeType,
      additions: side.additions,
      deletions: side.deletions,
      isBinary: side.isBinary,
      patch: side.patch,
      truncated: side.truncated
    }],
    totalFiles: 1,
    additions: side.additions,
    deletions: side.deletions,
    truncated: side.truncated,
    baseLabel,
    headLabel,
    mergeBase,
    untrackedFiles: []
  }
}

const targetDiff = computed(() => {
  const s = sides.value
  if (!s) return null
  return toDiffResult(s.targetSide, `merge-base ${s.mergeBase.slice(0, 7)}`, `目标 ${s.targetSha.slice(0, 7)}`, s.mergeBase, s.file)
})

const sourceDiff = computed(() => {
  const s = sides.value
  if (!s) return null
  return toDiffResult(s.sourceSide, `merge-base ${s.mergeBase.slice(0, 7)}`, `源 ${s.sourceSha.slice(0, 7)}`, s.mergeBase, s.file)
})
</script>

<style scoped>
.fc-card { background: #181418; border: 1px solid rgba(248, 113, 113, 0.42); border-radius: var(--r-md); padding: var(--sp-4); margin-bottom: var(--sp-5); }
.fc-head { display: flex; align-items: center; gap: var(--sp-2); margin-bottom: var(--sp-3); }
.fc-title { font-size: var(--fs-md); font-weight: 700; color: var(--danger-text); }
.fc-spacer { flex: 1; }
.fc-file { font-size: var(--fs-sm); color: var(--text-primary); background: rgba(0, 0, 0, 0.26); padding: var(--sp-2) var(--sp-3); border-radius: var(--r-sm); word-break: break-all; }
.fc-loading { font-size: var(--fs-sm); color: var(--warn); padding: var(--sp-3) 0; }
.fc-error { font-size: var(--fs-sm); color: var(--danger-text); background: var(--tint-danger); border: 1px solid var(--line-danger); border-radius: var(--r-sm); padding: var(--sp-2) var(--sp-3); margin-top: var(--sp-2); line-height: 1.55; }
.fc-base-line { font-size: var(--fs-2xs); color: var(--text-tertiary); margin-top: var(--sp-3); }
.fc-base-line b { color: var(--accent-bright); }
.fc-banner { font-size: var(--fs-sm); line-height: 1.6; border-radius: var(--r-sm); padding: var(--sp-2) var(--sp-3); margin-top: var(--sp-3); border: 1px solid; }
.fc-banner.conflict-overlap { color: #fecaca; background: var(--tint-danger); border-color: var(--line-danger); }
.fc-banner.only-adjacent { color: #fde68a; background: var(--tint-warn); border-color: var(--line-warn); }
.fc-banner.no-overlap, .fc-banner.no-edits { color: var(--text-secondary); background: rgba(255, 255, 255, 0.03); border-color: var(--border-strong); }
.fc-banner.degraded { color: #fde68a; background: var(--tint-warn); border-color: var(--line-warn); }
.fc-verdict-note { font-size: var(--fs-2xs); color: var(--text-tertiary); line-height: 1.55; margin-top: var(--sp-2); }
.fc-ov-list { display: flex; flex-direction: column; gap: var(--sp-2); margin-top: var(--sp-3); max-height: 360px; overflow-y: auto; }
.fc-ov-item { background: rgba(0, 0, 0, 0.25); border: 1px solid rgba(248, 113, 113, 0.25); border-radius: var(--r-sm); padding: var(--sp-2) var(--sp-3); }
.fc-ov-top { display: flex; align-items: center; gap: var(--sp-2); flex-wrap: wrap; font-size: var(--fs-2xs); }
.fc-ov-no { color: var(--danger); font-weight: 700; }
.fc-ov-range { color: var(--warn); font-weight: 600; }
.fc-approx { color: var(--accent-dim); margin-left: auto; }
.fc-ov-summary { font-size: var(--fs-sm); color: var(--text-primary); line-height: 1.6; margin-top: var(--sp-2); }
.fc-ov-btns { display: flex; flex-wrap: wrap; gap: var(--sp-2); margin-top: var(--sp-2); }
.fc-btn.hl-t:hover:not(:disabled) { border-color: var(--warn); color: var(--warn); }
.fc-btn.hl-s:hover:not(:disabled) { border-color: var(--danger); color: var(--danger-text); }
.fc-adj-details { margin-top: var(--sp-3); font-size: var(--fs-xs); color: var(--warn); }
.fc-adj-details summary { cursor: pointer; outline: none; }
.fc-adj-item { margin-top: var(--sp-2); color: var(--text-secondary); line-height: 1.6; background: rgba(0, 0, 0, 0.2); padding: var(--sp-2) var(--sp-3); border-radius: var(--r-xs); }
.fc-warn { font-size: var(--fs-xs); color: var(--warn); margin-top: var(--sp-2); }
.fc-cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: var(--sp-4); margin-top: var(--sp-4); }
.fc-col { min-width: 0; background: var(--bg-code); border: 1px solid var(--border); border-radius: var(--r-sm); overflow: hidden; }
.fc-col-head { display: flex; align-items: center; justify-content: space-between; gap: var(--sp-2); padding: var(--sp-2) var(--sp-3); font-size: var(--fs-xs); font-weight: 600; border-bottom: 1px solid var(--border); }
.fc-col-head.t { background: var(--tint-warn); color: var(--warn); }
.fc-col-head.s { background: var(--tint-danger); color: var(--danger); }
.fc-col-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.fc-col-stat { flex: none; font-size: var(--fs-2xs); color: var(--text-secondary); }
.fc-foot-tip { font-size: var(--fs-2xs); color: var(--text-tertiary); line-height: 1.6; margin-top: var(--sp-3); }
</style>
