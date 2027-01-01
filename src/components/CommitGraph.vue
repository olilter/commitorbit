<template>
  <div class="cg-wrap">
    <div ref="stageRef" class="cg-stage" tabindex="0"></div>

    <div v-if="!store.repoInfo && !store.loading" class="cg-empty-hint">
      <div class="cg-empty-title">尚未打开本地仓库</div>
      <div class="cg-empty-sub">在上方输入 Git 仓库路径并点击「打开仓库」（或「浏览」选择目录）即可查看真实提交星轨</div>
    </div>

    <!-- 自动翻页 / 加载按钮 -->
    <div v-if="store.hasMore || store.loadingMore" class="cg-more">
      <button class="pill-btn" :disabled="store.loadingMore" @click="store.loadMoreLocal()">
        {{ store.loadingMore ? '正在拉取更早历史…' : '向更早历史加载 500 条（滚到左边缘也会自动加载）' }}
      </button>
    </div>

    <!-- 底部读数条：HUD 与图例放进同一个 flex 容器，窄窗口下换行而不是互相遮挡 -->
    <div class="cg-bottombar">
      <div class="cg-hud mono">
        <span class="hud-item"><i class="dot" :style="{ background: hud.idle ? 'var(--text-muted)' : fpsColor }"></i>{{ hud.idle ? '空闲（无重绘）' : `${hud.fps} FPS` }}</span>
        <span class="hud-sep">·</span>
        <span>绘制 {{ hud.drawMs }}ms</span>
        <span class="hud-sep">·</span>
        <span>可见节点 {{ hud.visibleNodes.toLocaleString() }} / {{ store.totalLoaded.toLocaleString() }}</span>
        <span class="hud-sep hud-extra">·</span>
        <span class="hud-extra">标签 {{ hud.labelCount }}</span>
        <span class="hud-sep">·</span>
        <span>缩放 {{ Math.round(hud.scale * 100) }}%</span>
        <template v-if="store.metrics.layoutMs">
          <span class="hud-sep">·</span>
          <span class="hud-accent">布局 {{ store.metrics.layoutMs }}ms</span>
        </template>
      </div>

      <div class="cg-legend">
        <span><i class="lg" style="background:#2bb8a8"></i>主线 / 开放</span>
        <span v-if="store.mode === 'local'"><i class="lg" style="background:#34d399"></i>可干净合并</span>
        <span><i class="lg" style="background:#fbbf24"></i>评审 / 标签</span>
        <span><i class="lg" style="background:#f87171"></i>冲突预警</span>
        <span v-if="store.mode === 'local' && store.worktree?.hasChanges"><i class="lg-ring"></i>虚线环=未提交</span>
        <span v-if="store.highlightMeta"><i class="lg-ring" style="border-color:#f87171"></i>源侧冲突来源</span>
        <span v-if="store.highlightMeta"><i class="lg-ring" style="border-color:#fbbf24"></i>目标侧冲突来源</span>
        <span v-if="store.divergence?.mergeBaseSha"><i class="lg-ring" style="border-color:#2bb8a8"></i>A 侧独有链路</span>
        <span v-if="store.divergence?.mergeBaseSha"><i class="lg-ring" style="border-color:#fbbf24"></i>B 侧独有链路</span>
        <span v-if="store.divergence?.mergeBaseSha"><i class="lg-ring" style="border-color:#f8fafc"></i>共同祖先</span>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { GraphRenderer, type RenderStats } from '../render/GraphRenderer'
import { useGraphStore } from '../stores/graph'

const store = useGraphStore()
const stageRef = ref<HTMLDivElement | null>(null)
let renderer: GraphRenderer | null = null

const hud = reactive<RenderStats>({
  fps: 60, drawMs: 0, visibleNodes: 0, visibleEdges: 0, labelCount: 0, scale: 1, idle: false
})

const fpsColor = computed(() => (hud.fps >= 50 ? 'var(--accent)' : hud.fps >= 30 ? 'var(--warn)' : 'var(--danger)'))

let autoTimer: number | undefined

onMounted(async () => {
  await nextTick()
  if (!stageRef.value) return
  renderer = new GraphRenderer(stageRef.value, {
    onNodeClick: (sha, additive) => store.toggleSelect(sha, additive),
    onHoverChange: (sha) => { store.hoverSha = sha },
    onBadgeClick: (link) => { renderer?.focusPair(link.sourceSha, link.targetSha) },
    onStats: (s) => Object.assign(hud, s)
  })
  renderer.setOffsets(store.offsets)
  if (store.layout) renderer.setLayout(store.layout, store.links, false)
  renderer.setSelection(store.selectedShas.slice())
  syncHighlight()

  autoTimer = window.setInterval(() => {
    if (!renderer || store.mode !== 'local' || !store.hasMore || store.loadingMore || !store.layout) return
    const cam = renderer.getCamera()
    const st = store.layout
    if (st.orientation === 'orbit') {
      const wxLeft = cam.x - stageRef.value!.clientWidth / (2 * cam.scale)
      const idxLeft = -wxLeft / st.colGap
      if (idxLeft > st.count - 120) store.loadMoreLocal()
    } else {
      const wyBottom = cam.y + stageRef.value!.clientHeight / (2 * cam.scale)
      const idxBottom = wyBottom / st.laneGap
      if (idxBottom > st.count - 120) store.loadMoreLocal()
    }
  }, 600)
})

function syncHighlight() {
  if (!renderer) return
  if (store.divergence) {
    renderer.setDivergenceHighlight(store.divergenceASet, store.divergenceBSet, store.divergence.mergeBaseSha)
  } else {
    renderer.setHighlightSets(store.highlightSourceSet, store.highlightTargetSet)
  }
}

watch(() => store.version, () => {
  if (renderer && store.layout) {
    renderer.setLayout(store.layout, store.links, true)
    // 翻页 / 刷新新增节点后继续保持已有冲突来源或分叉归因高亮
    syncHighlight()
    const s = store.takePendingShift()
    if (s) renderer.compensateShift(s.dx, s.dy)
  }
})

watch(() => store.highlightVersion, () => {
  syncHighlight()
})

watch(() => store.resetToken, async () => {
  await nextTick()
  if (renderer && store.layout) renderer.resetView()
})

watch(() => store.links, (l) => {
  if (renderer && store.layout) renderer.setLayout(store.layout, l, true)
})

watch(() => store.selectedShas, (shas) => {
  renderer?.setSelection(shas.slice())
}, { deep: true })

function resetView() { renderer?.resetView() }
function clearOffsets() { renderer?.clearOffsets() }
function focusSha(sha: string) { renderer?.focusSha(sha, 1) }
function focusPair(a: string, b: string) { renderer?.focusPair(a, b) }

defineExpose({ resetView, clearOffsets, focusSha, focusPair })
onBeforeUnmount(() => {
  if (autoTimer) window.clearInterval(autoTimer)
  renderer?.destroy()
  renderer = null
})
</script>

<style scoped>
.cg-wrap {
  position: relative;
  flex: 1;
  min-width: 0;
  height: 100%;
  overflow: hidden;
  background: var(--bg-canvas);
}
.cg-stage {
  position: absolute;
  inset: 0;
  cursor: grab;
  user-select: none;
  touch-action: none;
  outline: none;
}
.cg-stage:active { cursor: grabbing; }

/* 底部读数条：两个胶囊放进同一 flex 行，放不下就换行，绝不互相覆盖 */
.cg-bottombar {
  position: absolute;
  left: var(--sp-4);
  right: var(--sp-4);
  bottom: var(--sp-4);
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: var(--sp-3);
  flex-wrap: wrap;
  pointer-events: none;
}
.cg-hud,
.cg-legend {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  padding: 6px var(--sp-4);
  border-radius: var(--r-md);
  background: rgba(17, 20, 27, 0.88);
  border: 1px solid var(--border);
  font-size: var(--fs-sm);
  color: var(--text-tertiary);
  min-width: 0;
}
.cg-hud { flex: 0 1 auto; overflow: hidden; white-space: nowrap; }
.cg-legend { flex: 0 1 auto; flex-wrap: wrap; row-gap: var(--sp-1); font-size: var(--fs-xs); }
.hud-item { display: inline-flex; align-items: center; gap: var(--sp-2); font-weight: 600; color: var(--text-secondary); }
.hud-sep { color: #3a4356; }
.hud-accent { color: var(--accent-bright); }
.dot { width: 7px; height: 7px; border-radius: 50%; display: inline-block; flex: none; }
@media (max-width: 1200px) { .hud-extra { display: none; } }

.cg-empty-hint {
  position: absolute;
  top: 42%;
  left: 50%;
  transform: translate(-50%, -50%);
  text-align: center;
  pointer-events: none;
  user-select: none;
  max-width: 420px;
}
.cg-empty-title { font-size: var(--fs-2xl); font-weight: 600; color: var(--text-secondary); margin-bottom: var(--sp-3); }
.cg-empty-sub { font-size: var(--fs-md); color: var(--text-tertiary); line-height: 1.65; }
.cg-more {
  position: absolute;
  top: var(--sp-4);
  left: 50%;
  transform: translateX(-50%);
}
.pill-btn {
  border-radius: var(--r-pill);
  color: var(--accent-bright);
  background: rgba(17, 20, 27, 0.9);
  border-color: var(--accent-border);
}
.pill-btn:hover:not(:disabled) { background: var(--tint-accent); }
.lg { display: inline-block; width: 8px; height: 8px; border-radius: 50%; margin-right: 5px; flex: none; }
.lg-ring {
  display: inline-block; width: 8px; height: 8px; border-radius: 50%;
  border: 1.5px dashed var(--accent-bright); margin-right: 5px; vertical-align: middle; flex: none;
}
</style>
