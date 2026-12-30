<template>
  <div class="dc-card">
    <div class="dc-head">
      <span class="dc-title">分叉归因（为什么岔开了）</span>
      <div class="dc-spacer"></div>
      <button v-if="d && d.mergeBaseSha" class="dc-btn" title="在图上聚焦分叉两端提交" @click="emit('focus-pair', d.aSha, d.bSha)">聚焦两端</button>
      <button class="dc-btn" title="关闭分叉归因并清除图上高亮" @click="store.clearDivergenceHighlight()">✕</button>
    </div>

    <div v-if="store.divergenceLoading" class="dc-loading">正在计算共同祖先与两侧独有提交…</div>
    <div v-if="store.divergenceError" class="dc-error">{{ store.divergenceError }}</div>

    <template v-if="d">
      <div class="dc-pair mono" :title="d.aLabel + ' vs ' + d.bLabel">
        <span class="dc-side-a">A: {{ d.aLabel }}</span>
        <span class="dc-vs">对比</span>
        <span class="dc-side-b">B: {{ d.bLabel }}</span>
      </div>

      <div v-if="!d.mergeBaseSha" class="dc-warn">
        这两个提交没有共同祖先（merge-base），可能来自互不相关的 orphan 分支历史（unrelated histories），不存在分叉点。
      </div>

      <template v-else>
        <div class="dc-base" :title="'merge-base 是两条分支分岔前最后一个共同提交（像两条河分岔前的汇合口）。点击查看该提交。' + (d.mergeBaseSubject ? '\n' + d.mergeBaseSubject : '')" @click="emit('open-commit', d.mergeBaseSha)">
          <i class="dc-ring-base"></i>
          <span class="dc-base-lbl">共同祖先</span>
          <b class="mono dc-base-sha">{{ d.mergeBaseSha.slice(0, 8) }}</b>
          <span class="dc-base-subj">{{ d.mergeBaseSubject || '' }}</span>
        </div>

        <div class="dc-stats">
          <div class="dc-stat a">
            <div class="dc-num mono">{{ d.aheadCount }}</div>
            <div class="dc-key">A（{{ d.aLabel }}）独有</div>
          </div>
          <div class="dc-stat b">
            <div class="dc-num mono">{{ d.behindCount }}</div>
            <div class="dc-key">B（{{ d.bLabel }}）独有</div>
          </div>
        </div>

        <div v-if="d.aheadCount === 0 && d.behindCount > 0" class="dc-tip">
          A 侧没有独有提交，说明 A 的提交已全部包含在 B 中（B 直接领先 A {{ d.behindCount }} 个提交）。
        </div>
        <div v-else-if="d.behindCount === 0 && d.aheadCount > 0" class="dc-tip">
          B 侧没有独有提交，说明 B 的提交已全部包含在 A 中（A 领先 B {{ d.aheadCount }} 个提交，可直接快进合并）。
        </div>
        <div v-else-if="d.aheadCount > 0 && d.behindCount > 0" class="dc-tip neutral">
          两侧自共同祖先起各自走出了不同的提交，这就是两条分支「岔开」的直接原因。
        </div>

        <!-- A 独有列表 -->
        <div v-if="d.aheadShas.length" class="dc-list-block">
          <div class="dc-list-head"><i class="dot a"></i>A 独有提交（点击看该提交的说明与 Diff）</div>
          <div class="dc-list">
            <div
              v-for="sha in shownAhead"
              :key="'a-' + sha"
              class="dc-item"
              :class="{ active: store.selectedShas.includes(sha) }"
              :title="sha"
              @click="emit('open-commit', sha)"
            >
              <span class="mono dc-isha">{{ sha.slice(0, 8) }}</span>
              <span class="dc-isubj">{{ subjectOf(sha) }}</span>
            </div>
          </div>
          <button v-if="d.aheadShas.length > limitA" class="dc-more-btn" @click="limitA += 120">
            再显示一批（当前 {{ shownAhead.length }} / {{ d.aheadShas.length }}）
          </button>
        </div>

        <!-- B 独有列表 -->
        <div v-if="d.behindShas.length" class="dc-list-block">
          <div class="dc-list-head"><i class="dot b"></i>B 独有提交（点击看该提交的说明与 Diff）</div>
          <div class="dc-list">
            <div
              v-for="sha in shownBehind"
              :key="'b-' + sha"
              class="dc-item"
              :class="{ active: store.selectedShas.includes(sha) }"
              :title="sha"
              @click="emit('open-commit', sha)"
            >
              <span class="mono dc-isha">{{ sha.slice(0, 8) }}</span>
              <span class="dc-isubj">{{ subjectOf(sha) }}</span>
            </div>
          </div>
          <button v-if="d.behindShas.length > limitB" class="dc-more-btn" @click="limitB += 120">
            再显示一批（当前 {{ shownBehind.length }} / {{ d.behindShas.length }}）
          </button>
        </div>

        <div class="dc-legend">图上：青色环/线 = A 独有链路，琥珀环/线 = B 独有链路，亮白双环 = 共同祖先，无关节点已淡化。</div>
        <div v-if="loadedStats.total > 0 && loadedStats.loaded < loadedStats.total" class="dc-warn">
          已在当前星轨图加载范围内高亮 {{ loadedStats.loaded }}/{{ loadedStats.total }} 个独有提交；向左滚动或点击下方按钮加载更早历史后会自动亮起。
          <button v-if="store.hasMore" class="dc-more-btn" :disabled="store.loadingMore" @click="store.loadMoreLocal()">
            {{ store.loadingMore ? '加载中…' : '加载更早历史 500 条' }}
          </button>
        </div>
        <div v-if="d.listTruncated" class="dc-warn">独有提交超过 5000 个，高亮列表仅取前 5000 个（上方统计数字为精确总数）。</div>
      </template>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useGraphStore } from '../stores/graph'

const store = useGraphStore()
const emit = defineEmits<{
  (e: 'focus-pair', a: string, b: string): void
  (e: 'open-commit', sha: string): void
}>()

const d = computed(() => store.divergence)
const limitA = ref(60)
const limitB = ref(60)

watch(() => d.value?.aSha + '|' + d.value?.bSha, () => {
  limitA.value = 60
  limitB.value = 60
})

const shownAhead = computed(() => (d.value?.aheadShas || []).slice(0, limitA.value))
const shownBehind = computed(() => (d.value?.behindShas || []).slice(0, limitB.value))

// 未加载进图的独有提交：低并发按需补齐 subject（缓存于 store.details，本地去重防重复请求）
const requestedSubjects = new Set<string>()
let subjectFetchRun = 0
async function pumpSubjectPrefetch() {
  const run = ++subjectFetchRun
  const queue = [...shownAhead.value, ...shownBehind.value].filter(
    sha => !store.commitMap.has(sha) && !store.details[sha] && !requestedSubjects.has(sha)
  )
  let cursor = 0
  const worker = async () => {
    while (cursor < queue.length && run === subjectFetchRun) {
      const sha = queue[cursor++]
      requestedSubjects.add(sha)
      await store.loadDetail(sha)
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker))
}
watch([shownAhead, shownBehind], () => { void pumpSubjectPrefetch() }, { immediate: true })

const loadedStats = computed(() => {
  void store.version // 翻页 / 自动刷新后重算已加载命中数
  const dd = d.value
  if (!dd) return { loaded: 0, total: 0 }
  let loaded = 0
  for (const s of dd.aheadShas) if (store.commitMap.has(s)) loaded++
  for (const s of dd.behindShas) if (store.commitMap.has(s)) loaded++
  return { loaded, total: dd.aheadShas.length + dd.behindShas.length }
})

function subjectOf(sha: string): string {
  return store.commitMap.get(sha)?.subject || store.details[sha]?.message.split('\n')[0] || '…'
}
</script>

<style scoped>
.dc-card { background: #12181a; border: 1px solid rgba(43, 184, 168, 0.36); border-radius: 8px; padding: 10px; margin-bottom: 12px; }
.dc-head { display: flex; align-items: center; gap: 6px; margin-bottom: 8px; }
.dc-title { font-size: 12px; font-weight: 700; color: #5eead4; }
.dc-spacer { flex: 1; }
.dc-btn { background: #1b2130; border: 1px solid #2d3648; color: #cbd5e1; border-radius: 4px; padding: 2px 7px; font-size: 11px; cursor: pointer; }
.dc-btn:hover { border-color: #2bb8a8; color: #5eead4; }
.dc-loading { font-size: 11.5px; color: #94a3b8; padding: 4px 0; }
.dc-error { font-size: 11.5px; color: #fca5a5; background: rgba(248, 113, 113, 0.1); border-radius: 5px; padding: 6px 8px; margin-bottom: 6px; line-height: 1.5; }
.dc-pair { font-size: 11px; color: #cbd5e1; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.dc-side-a { color: #5eead4; font-weight: 600; }
.dc-side-b { color: #fbbf24; font-weight: 600; }
.dc-vs { color: #64748b; font-size: 10px; }
.dc-base { display: flex; align-items: center; gap: 6px; margin-top: 8px; padding: 6px 8px; background: rgba(255,255,255,0.03); border: 1px solid #232c38; border-radius: 6px; cursor: pointer; font-size: 11px; }
.dc-base:hover { border-color: #5eead4; }
.dc-ring-base { width: 10px; height: 10px; border-radius: 50%; border: 2px solid #f8fafc; box-shadow: 0 0 0 2px rgba(94, 234, 212, 0.35); flex-shrink: 0; }
.dc-base-lbl { color: #94a3b8; flex-shrink: 0; }
.dc-base-sha { color: #5eead4; flex-shrink: 0; }
.dc-base-subj { color: #cbd5e1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.dc-stats { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 8px; }
.dc-stat { background: rgba(0,0,0,0.22); border: 1px solid #232a3a; border-radius: 6px; padding: 6px 8px; }
.dc-stat.a { border-left: 3px solid #2bb8a8; }
.dc-stat.b { border-left: 3px solid #fbbf24; }
.dc-num { font-size: 17px; font-weight: 700; color: #f1f5f9; }
.dc-stat.a .dc-num { color: #5eead4; }
.dc-stat.b .dc-num { color: #fbbf24; }
.dc-key { font-size: 10.5px; color: #94a3b8; margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dc-tip { font-size: 11px; line-height: 1.55; color: #5eead4; background: rgba(43, 184, 168, 0.08); border-radius: 5px; padding: 6px 8px; margin-top: 8px; }
.dc-tip.neutral { color: #94a3b8; background: rgba(255,255,255,0.03); }
.dc-list-block { margin-top: 8px; }
.dc-list-head { display: flex; align-items: center; gap: 5px; font-size: 11px; color: #cbd5e1; margin-bottom: 4px; }
.dot { width: 7px; height: 7px; border-radius: 50%; display: inline-block; }
.dot.a { background: #2bb8a8; }
.dot.b { background: #fbbf24; }
.dc-list { max-height: 200px; overflow-y: auto; background: rgba(0,0,0,0.24); border-radius: 5px; padding: 3px; }
.dc-item { display: flex; align-items: center; gap: 6px; padding: 4px 6px; border-radius: 4px; cursor: pointer; font-size: 11px; }
.dc-item:hover { background: #1c2433; }
.dc-item.active { background: rgba(43, 184, 168, 0.16); }
.dc-isha { color: #7dd3c8; flex-shrink: 0; font-size: 10.5px; }
.dc-isubj { color: #cbd5e1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.dc-more-btn { margin-top: 5px; width: 100%; background: #171d29; border: 1px dashed #2d3648; color: #94a3b8; border-radius: 4px; padding: 3px 6px; font-size: 10.5px; cursor: pointer; }
.dc-more-btn:hover { color: #5eead4; border-color: rgba(43, 184, 168, 0.5); }
.dc-legend { font-size: 10.5px; color: #7dd3c8; margin-top: 8px; line-height: 1.5; }
.dc-warn { font-size: 10.5px; color: #fbbf24; line-height: 1.55; margin-top: 6px; }
</style>
