<template>
  <div v-if="store.precheckResults.length" class="pc-list">
    <div class="pc-head">
      <span class="pc-title">合并预检结果（{{ store.precheckResults.length }}）</span>
      <button class="pc-btn" @click="store.clearPrechecks()">清空全部</button>
    </div>
    <div v-for="item in store.precheckResults" :key="item.key" class="pc-card" :class="{ conflict: !item.clean && !item.alreadyUpToDate }">
      <div class="pc-row-top">
        <span class="pc-pill" :class="pillClass(item)">
          {{ statusText(item) }}
        </span>
        <div class="pc-spacer"></div>
        <button class="pc-btn" @click="emit('locate', item)">定位弧线</button>
        <button class="pc-btn danger" title="移除这条预检弧" @click="store.removePrecheck(item.key)">✕</button>
      </div>
      <div class="pc-route">
        <b class="mono">{{ item.sourceLabel }}</b>
        <span class="pc-arrow">合入 →</span>
        <b class="mono">{{ item.targetLabel }}</b>
      </div>
      <div class="pc-shas mono">{{ item.sourceSha.slice(0, 8) }} → {{ item.targetSha.slice(0, 8) }}<span v-if="item.mergeBase"> · base {{ item.mergeBase.slice(0, 7) }}</span></div>
      <div class="pc-div-actions">
        <button
          class="pc-btn div-btn"
          :disabled="store.divergenceLoading"
          title="分析源分支与目标分支的共同祖先、两侧独有提交数量并高亮两条分叉链路（M4-A）"
          @click="emit('analyze-divergence', item)"
        >
          {{ store.divergenceLoading ? '分析中…' : '分析分叉归因' }}
        </button>
      </div>
      <div v-if="item.alreadyUpToDate" class="pc-desc">目标分支已包含源分支全部提交，无需合并。</div>
      <div v-else-if="item.clean" class="pc-desc clean">三方合并在内存演练通过，无冲突；图上以绿实线弧标出（未修改任何文件）。</div>
      <div v-else class="pc-desc bad">
        <template v-if="item.note">
          <span class="pc-timeout-note">{{ item.note }}</span>
        </template>
        <template v-else-if="item.truncated">
          冲突文件非常多，预检输出超过 4MB 已截断：当前已解析出约 <b>{{ item.conflictCount }}</b> 个（仅列出前 {{ item.conflictFiles.length }} 个）。<b>系统已按「非干净合并」保守处理，绝不会误判为可干净合并。</b>
        </template>
        <template v-else>
          把源分支合入目标分支预计产生 <b>{{ item.conflictCount }}</b> 个冲突文件。悬停图上红色弧线徽章也可快速查看。
        </template>
        <div v-if="item.truncated && !item.note" class="pc-trunc-warn">提示：因列表未完整展开，下方「冲突来源高亮」只覆盖已列出的冲突文件；建议用真实 git 合并或缩小分支差异范围复核。</div>
        <details v-if="item.conflictFiles.length" class="pc-files-details">
          <summary>展开冲突文件列表（前 {{ item.conflictFiles.length }} 个）</summary>
          <div class="pc-files mono">
            <div
              v-for="f in item.conflictFiles"
              :key="f"
              class="pc-file clickable"
              :class="{ active: store.fileConflictKey === item.key && store.fileConflictAnalysis?.file === f }"
              :title="f + ' — 点击做两侧行级区间重叠归因（M4-B）'"
              @click="emit('analyze-file', item, f)"
            >
              <span class="pc-file-name">{{ f }}</span>
              <span class="pc-file-act">行级归因</span>
            </div>
            <div v-if="item.conflictCount > item.conflictFiles.length" class="pc-more">… 其余 {{ item.conflictCount - item.conflictFiles.length }} 个略</div>
          </div>
          <div class="pc-file-hint">点击任一冲突文件，查看两侧分别改了哪几行、哪些行区间撞车。</div>
        </details>
      </div>

      <!-- M3-C 冲突前路径高亮（超时降级/截断且无已列冲突文件时没有可定位的文件，隐藏按钮） -->
      <div v-if="!item.clean && !item.alreadyUpToDate && item.conflictFiles.length" class="pc-hl-actions">
        <button
          class="pc-btn hl-btn"
          :class="{ active: store.highlightMeta?.key === item.key }"
          :disabled="!!store.highlightLoadingKey"
          title="找出自共同祖先以来修改过这些冲突文件的两边提交，并在星轨上高亮"
          @click="store.toggleConflictHighlight(item)"
        >
          {{ store.highlightLoadingKey === item.key ? '正在定位来源提交…' : store.highlightMeta?.key === item.key ? '清除来源高亮' : '高亮冲突来源提交' }}
        </button>
      </div>
      <div v-if="store.highlightMeta?.key === item.key && store.conflictHighlightSummary" class="pc-hl-box">
        <div class="pc-hl-line">
          <i class="hl-ring src"></i><span>源分支 <b>{{ item.sourceLabel }}</b>：改动冲突文件的提交 {{ store.conflictHighlightSummary.sourceTotal }} 个</span>
        </div>
        <div class="pc-hl-line">
          <i class="hl-ring tgt"></i><span>目标分支 <b>{{ item.targetLabel }}</b>：改动冲突文件的提交 {{ store.conflictHighlightSummary.targetTotal }} 个</span>
        </div>
        <div v-if="store.conflictHighlightSummary.loadedTotal < store.conflictHighlightSummary.total" class="pc-hl-more">
          已在当前加载的提交中高亮 {{ store.conflictHighlightSummary.loadedTotal }}/{{ store.conflictHighlightSummary.total }} 个（源 {{ store.conflictHighlightSummary.loadedSource }}/{{ store.conflictHighlightSummary.sourceTotal }} · 目标 {{ store.conflictHighlightSummary.loadedTarget }}/{{ store.conflictHighlightSummary.targetTotal }}），向左滚动加载更多后自动生效。
        </div>
        <div v-else class="pc-hl-ok">
          已在星轨上标出全部 {{ store.conflictHighlightSummary.total }} 个来源节点（红环=源侧，琥珀环=目标侧），无关节点已淡化。
        </div>
        <div class="pc-hl-btns">
          <button
            v-if="store.firstLoadedHighlightSha"
            class="pc-btn"
            title="选中并聚焦一个当前已加载的来源提交，查看它改了哪些行"
            @click="emit('focus-sha', store.firstLoadedHighlightSha)"
          >定位并查看一个来源提交</button>
          <button v-if="store.hasMore" class="pc-btn" :disabled="store.loadingMore" @click="store.loadMoreLocal()">
            {{ store.loadingMore ? '加载中…' : '加载更早历史' }}
          </button>
        </div>
      </div>
      <div v-if="!endpointsLoaded(item)" class="pc-warn">弧线端点不在当前已加载节点范围内（向更早历史翻页加载后会自动显示）。</div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { useGraphStore, type PrecheckItem } from '../stores/graph'

const store = useGraphStore()
const emit = defineEmits<{
  (e: 'locate', item: PrecheckItem): void
  (e: 'focus-sha', sha: string): void
  (e: 'analyze-divergence', item: PrecheckItem): void
  (e: 'analyze-file', item: PrecheckItem, file: string): void
}>()

function pillClass(item: PrecheckItem) {
  if (item.alreadyUpToDate) return 'p-contained'
  return item.clean ? 'p-clean' : 'p-conflict'
}

function statusText(item: PrecheckItem) {
  if (item.alreadyUpToDate) return '已包含'
  if (item.clean) return '可干净合并'
  if (item.note) return '预检超时（保守）'
  if (item.truncated) return '大量冲突（已截断）'
  return `冲突 ${item.conflictCount}`
}

function endpointsLoaded(item: PrecheckItem): boolean {
  const st = store.layout
  return !!st && st.bySha.has(item.sourceSha) && st.bySha.has(item.targetSha)
}
</script>

<style scoped>
.pc-list { display: flex; flex-direction: column; gap: 8px; margin-bottom: 14px; }
.pc-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 2px; }
.pc-title { font-size: 12px; font-weight: 600; color: #cbd5e1; }
.pc-spacer { flex: 1; }
.pc-card { background: #141a19; border: 1px solid rgba(52, 211, 153, 0.32); border-radius: 8px; padding: 10px; }
.pc-card.conflict { background: #1a1417; border-color: rgba(248, 113, 113, 0.36); }
.pc-row-top { display: flex; align-items: center; gap: 6px; margin-bottom: 7px; }
.pc-pill { font-size: 11px; font-weight: 700; padding: 2px 8px; border-radius: 4px; }
.p-clean { background: rgba(52, 211, 153, 0.16); color: #34d399; }
.p-contained { background: rgba(43, 184, 168, 0.14); color: #5eead4; }
.p-conflict { background: rgba(248, 113, 113, 0.18); color: #f87171; }
.pc-btn {
  background: #1b2130; border: 1px solid #2d3648; color: #cbd5e1; border-radius: 4px;
  padding: 2px 7px; font-size: 11px; cursor: pointer;
}
.pc-btn:hover { border-color: #4b5b7a; }
.pc-btn.danger:hover { border-color: #f87171; color: #fca5a5; }
.pc-route { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12px; color: #eef2f7; }
.pc-arrow { color: #94a3b8; font-size: 11px; }
.pc-shas { font-size: 10.5px; color: #64748b; margin-top: 4px; }
.pc-desc { font-size: 11.5px; line-height: 1.55; color: #cbd5e1; margin-top: 6px; }
.pc-desc.clean { color: #6ee7b7; }
.pc-desc.bad { color: #fca5a5; }
.pc-timeout-note { color: #fbbf24; }
.pc-trunc-warn { margin-top: 6px; font-size: 11px; color: #fbbf24; line-height: 1.5; }
.pc-files-details { margin-top: 6px; }
.pc-files-details summary { cursor: pointer; color: #f87171; font-size: 11px; outline: none; }
.pc-files { margin-top: 5px; background: rgba(0, 0, 0, 0.25); border-radius: 5px; padding: 6px 8px; max-height: 180px; overflow-y: auto; }
.pc-file { font-size: 11px; color: #e2e8f0; line-height: 1.6; display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 2px 4px; border-radius: 3px; }
.pc-file.clickable { cursor: pointer; }
.pc-file.clickable:hover { background: rgba(248, 113, 113, 0.14); }
.pc-file.active { background: rgba(248, 113, 113, 0.2); }
.pc-file-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.pc-file-act { font-size: 10px; color: #fca5a5; border: 1px solid rgba(248, 113, 113, 0.35); border-radius: 3px; padding: 0 4px; flex-shrink: 0; }
.pc-file-hint { font-size: 10.5px; color: #94a3b8; margin-top: 5px; }
.pc-div-actions { display: flex; gap: 6px; margin-top: 7px; }
.div-btn:hover:not(:disabled) { border-color: rgba(43, 184, 168, 0.55); color: #5eead4; }
.div-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.pc-more { font-size: 11px; color: #94a3b8; margin-top: 3px; }
.pc-warn { font-size: 11px; color: #fbbf24; margin-top: 6px; }
.pc-hl-actions { margin-top: 8px; display: flex; gap: 6px; }
.hl-btn.active { border-color: rgba(248, 113, 113, 0.55); color: #fca5a5; background: rgba(248, 113, 113, 0.1); }
.hl-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.pc-hl-box { margin-top: 8px; background: rgba(0, 0, 0, 0.22); border: 1px solid rgba(248, 113, 113, 0.2); border-radius: 6px; padding: 8px; }
.pc-hl-line { display: flex; align-items: center; gap: 7px; font-size: 11px; color: #e2e8f0; line-height: 1.65; }
.pc-hl-line b { color: #f8fafc; }
.hl-ring { width: 9px; height: 9px; border-radius: 50%; display: inline-block; flex-shrink: 0; border: 2px solid; }
.hl-ring.src { border-color: #f87171; }
.hl-ring.tgt { border-color: #fbbf24; }
.pc-hl-more { font-size: 11px; color: #fbbf24; margin-top: 6px; line-height: 1.55; }
.pc-hl-ok { font-size: 11px; color: #5eead4; margin-top: 6px; line-height: 1.55; }
.pc-hl-btns { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
</style>
