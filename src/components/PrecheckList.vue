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
      <div v-if="item.alreadyUpToDate" class="pc-desc">目标分支已包含源分支全部提交，无需合并。</div>
      <div v-else-if="item.clean" class="pc-desc clean">三方合并在内存演练通过，无冲突；图上以绿实线弧标出（未修改任何文件）。</div>
      <div v-else class="pc-desc bad">
        把源分支合入目标分支预计产生 <b>{{ item.conflictCount }}</b> 个冲突文件。悬停图上红色弧线徽章也可快速查看。
        <details class="pc-files-details">
          <summary>展开冲突文件列表</summary>
          <div class="pc-files mono">
            <div v-for="f in item.conflictFiles" :key="f" class="pc-file" :title="f">{{ f }}</div>
            <div v-if="item.conflictCount > item.conflictFiles.length" class="pc-more">… 其余 {{ item.conflictCount - item.conflictFiles.length }} 个略</div>
          </div>
        </details>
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
}>()

function pillClass(item: PrecheckItem) {
  if (item.alreadyUpToDate) return 'p-contained'
  return item.clean ? 'p-clean' : 'p-conflict'
}

function statusText(item: PrecheckItem) {
  if (item.alreadyUpToDate) return '已包含'
  return item.clean ? '可干净合并' : `冲突 ${item.conflictCount}`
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
.pc-files-details { margin-top: 6px; }
.pc-files-details summary { cursor: pointer; color: #f87171; font-size: 11px; outline: none; }
.pc-files { margin-top: 5px; background: rgba(0, 0, 0, 0.25); border-radius: 5px; padding: 6px 8px; max-height: 180px; overflow-y: auto; }
.pc-file { font-size: 11px; color: #e2e8f0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; line-height: 1.6; }
.pc-more { font-size: 11px; color: #94a3b8; margin-top: 3px; }
.pc-warn { font-size: 11px; color: #fbbf24; margin-top: 6px; }
</style>
