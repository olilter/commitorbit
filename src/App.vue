<template>
  <div class="app-shell">
    <header class="topbar">
      <div class="brand">
        <svg width="28" height="28" viewBox="0 0 32 32" fill="none" aria-hidden="true">
          <rect width="32" height="32" rx="8" fill="#0d0f14" stroke="#232834" />
          <ellipse cx="16" cy="16" rx="11" ry="6.5" transform="rotate(-25 16 16)" stroke="#2bb8a8" stroke-width="2" />
          <circle cx="16" cy="16" r="4.5" fill="#5eead4" />
        </svg>
        <div class="brand-text">
          <span class="brand-name">CommitOrbit</span>
          <span class="brand-sub">星轨</span>
        </div>
      </div>

      <div class="toolbar">
        <div class="repo-box">
          <input
            v-model="repoPath"
            class="repo-input mono"
            placeholder="输入本地 Git 仓库路径，如 E:\commitorbit"
            @keyup.enter="openPath(repoPath)"
          />
          <button class="tb-btn" @click="pickFolder">浏览…</button>
          <button class="tb-btn accent" :disabled="store.loading" @click="openPath(repoPath)">
            {{ store.loading ? '打开中…' : '打开仓库' }}
          </button>
        </div>

        <template v-if="store.repoInfo">
          <div class="sep"></div>
          <button class="tb-btn" :class="{ accent: store.liveWatch }" @click="store.toggleLiveWatch()">
            {{ store.liveWatch ? '监听中 · 点击暂停' : '恢复监听' }}
          </button>
          <button class="tb-btn" :disabled="store.syncing" @click="store.performRefresh(false)">
            {{ store.syncing ? '同步中…' : '立即同步' }}
          </button>
          <button
            v-if="store.worktree?.hasChanges"
            class="tb-btn wt-btn"
            :title="store.worktree.truncated ? '工作区状态输出超过 4MiB 已截断，数量仅为部分统计；点击聚焦并查看未提交 Diff' : '聚焦并查看未提交工作区行级 Diff'"
            @click="openWorktreeNode"
          >
            未提交改动 ({{ store.worktree.truncated ? '≥' : '' }}{{ store.worktree.staged + store.worktree.unstaged + store.worktree.untracked }}{{ store.worktree.truncated ? ' · 已截断' : '' }})
          </button>
          <div ref="branchWrapRef" class="branch-menu-wrap">
            <button
              class="tb-btn"
              :class="{ active: branchPanelOpen }"
              :disabled="!store.repoInfo"
              title="本地分支切换、新建分支、新建标签"
              @click="toggleBranchPanel"
            >
              分支：{{ store.repoInfo?.headBranch || '游离 HEAD' }} ▾
            </button>
            <BranchPanel
              v-if="branchPanelOpen"
              :preset="branchPreset"
              @close="branchPanelOpen = false"
              @switched="onBranchSwitched"
            />
          </div>
          <button
            class="tb-btn undo-btn"
            :disabled="!store.undoStack.length || store.opsBusy"
            :title="undoTooltip"
            @click="doUndo"
          >
            撤销 ↩<span v-if="store.undoStack.length" class="undo-count">{{ store.undoStack.length }}</span>
          </button>
        </template>

        <div class="sep"></div>

        <button class="tb-btn" @click="toggleOrientation">
          {{ store.orientation === 'orbit' ? '切换纵向紧凑' : '切换横向星轨' }}
        </button>
        <button class="tb-btn" @click="graphRef?.resetView()">回到最新</button>
        <button class="tb-btn" @click="graphRef?.clearOffsets()">重置排布</button>
        <button class="tb-btn" :class="{ active: panelWide }" title="加宽右侧面板（选中工作区节点时自动加宽）" @click="widePanel = !widePanel">
          {{ widePanel ? '恢复窄栏' : workbenchWide ? '已自动加宽' : '加宽 Diff 栏' }}
        </button>
      </div>
    </header>

    <div class="subbar">
      <span class="mode-badge local">{{ store.repoInfo ? '本地真实仓库' : '未打开仓库' }}</span>
      <span v-if="store.repoInfo" class="live-badge" :class="{ paused: !store.liveWatch }">
        ● {{ store.liveWatch ? '.git 实时监听已开启' : '自动监听已暂停' }}
      </span>
      <span v-if="store.lastSyncText && store.repoInfo" class="sub-item accent">{{ store.lastSyncText }}</span>
      <span v-if="store.opsNotice && store.repoInfo" class="sub-item accent ops-notice">{{ store.opsNotice }}</span>
      <span v-if="store.repoInfo" class="mono sub-item path-ellipsis" :title="store.repoInfo.path">{{ store.repoInfo.path }}</span>
      <span class="sub-item">分支/标签：{{ store.refs.length }}</span>
      <span class="sub-item">已加载：<b>{{ store.totalLoaded.toLocaleString() }}</b></span>
      <span v-if="store.repoInfo" class="sub-item">HEAD：{{ store.repoInfo?.headBranch || 'detached' }}</span>
      <div class="spacer"></div>
      <span class="sub-item muted">滚轮缩放 · 空白拖动平移 · 拖节点自由排布 · 单击看行级 Diff · Shift/连点双选对比</span>
    </div>

    <div v-if="store.errorMsg" class="err-banner">
      <span>{{ store.errorMsg }}</span>
      <button class="close-btn" @click="store.errorMsg = ''">✕</button>
    </div>
    <div v-if="store.opsError && !branchPanelOpen" class="err-banner">
      <span class="ops-banner-text">{{ store.opsError }}</span>
      <button class="close-btn" @click="store.opsError = ''">✕</button>
    </div>

    <main class="main-area">
      <CommitGraph ref="graphRef" />

      <aside class="panel" :class="{ wide: panelWide }">
        <!-- 持续可见的预检结果卡片（点击预检后立即看到，不随切换选区消失） -->
        <PrecheckList
          v-if="store.precheckResults.length"
          @locate="onLocatePrecheck"
          @focus-sha="onFocusSha"
          @analyze-divergence="onPrecheckDivergence"
          @analyze-file="onPrecheckFile"
        />
        <DivergenceCard v-if="store.divergence || store.divergenceLoading || store.divergenceError" @focus-pair="onDivergenceFocusPair" @open-commit="onDivergenceOpenCommit" />
        <ConflictAttribution v-if="store.fileConflictSides || store.fileConflictLoading || store.fileConflictError" />

        <!-- 未选中 -->
        <template v-if="store.selectedShas.length === 0">
          <h3 class="p-title">提交星轨工作台</h3>
          <p class="p-desc">
            支持外部终端执行 <code>git commit / checkout / stash</code> 后自动生长节点（只监听 .git，不扫描源码目录）；点击任意节点查看完整行级 Diff。
          </p>

          <div class="stat-grid">
            <div class="stat-card"><div class="sc-val mono">{{ store.metrics.layoutMs }}<small> ms</small></div><div class="sc-key">泳道布局耗时</div></div>
            <div class="stat-card"><div class="sc-val mono">{{ store.metrics.dataMs }}<small> ms</small></div><div class="sc-key">数据遍历/生成</div></div>
            <div class="stat-card"><div class="sc-val mono">{{ maxLane + 1 }}</div><div class="sc-key">活跃泳道数</div></div>
            <div class="stat-card"><div class="sc-val mono">{{ store.links.length }}</div><div class="sc-key">关系连线</div></div>
          </div>

          <!-- M2-D 分支合并预检 -->
          <div class="sec-head">三方合并冲突预检（内存演练，不改工作区）</div>
          <div v-if="store.repoInfo" class="pre-form">
            <div class="pre-field">
              <span class="pre-label">目标分支（合入到这里）</span>
              <select v-model="store.mergeTargetBranch" class="pre-select mono">
                <option v-for="b in branchRefsAll" :key="'t-' + b.fullName" :value="b.name">{{ b.name }}</option>
              </select>
            </div>
            <div class="pre-field">
              <span class="pre-label">源分支（被合入的分支）</span>
              <select v-model="store.mergeSourceBranch" class="pre-select mono">
                <option v-for="b in branchRefsAll" :key="'s-' + b.fullName" :value="b.name">{{ b.name }}</option>
              </select>
            </div>
            <div class="pre-actions">
              <button class="mini-btn primary-mini" :disabled="store.precheckLoading" @click="store.runPrecheckBranches()">
                {{ store.precheckLoading ? '预检中…' : '预检合并' }}
              </button>
              <button class="mini-btn" title="交换源与目标" @click="swapPrecheckBranches">⇄ 互换方向</button>
            </div>
            <div class="muted-hint">也可在图上双选两个提交后一键预检；绿实线弧=干净合并，红弧=有冲突文件。双选真实提交会自动给出分叉归因；冲突文件可点击看「哪几行撞车」的行级归因。</div>
          </div>
          <div v-else class="muted-box">打开本地真实仓库后可使用分支冲突预检与未提交节点入图。</div>

          <div class="sec-head">分支引用（点击定位并查看 Diff）</div>
          <div class="branch-list">
            <div
              v-for="b in branchRefs"
              :key="b.fullName"
              class="branch-row"
              :title="'点击查看 ' + b.name + ' 顶端提交'"
              @click="locateBranch(b.sha)"
            >
              <i class="br-dot" :style="{ background: b.name === store.defaultBranch ? '#2bb8a8' : '#6b8fd6' }"></i>
              <span class="br-name mono">{{ b.name }}</span>
              <span v-if="b.isHead" class="br-head">HEAD</span>
              <span class="mono br-sha">{{ b.sha.slice(0, 7) }}</span>
            </div>
            <div v-if="!branchRefs.length" class="muted-box">暂无分支</div>
          </div>

          <template v-if="store.mode === 'local' && store.stashes.length">
            <div class="sec-head">Stash 快照（已合成虚线节点入图）</div>
            <div class="branch-list">
              <div v-for="s in store.stashes.slice(0, 12)" :key="s.virtualSha" class="branch-row" @click="openStashNode(s.virtualSha)">
                <span class="stash-tag mono">{{ s.selector }}</span>
                <span class="br-name">{{ s.message }}</span>
              </div>
            </div>
          </template>
        </template>

        <!-- 单选 -->
        <template v-else-if="store.selectedShas.length === 1">
          <div class="sel-head">
            <span class="sha-badge mono">{{ selectedBadgeText }}</span>
            <div class="spacer"></div>
            <button class="mini-btn" title="聚焦此节点" @click="graphRef?.focusSha(store.selectedShas[0])">定位</button>
            <button class="mini-btn" @click="store.clearSelection()">取消</button>
          </div>

          <!-- 工作区虚拟节点：M5 提交工作台（压测/非本地模式仅保留只读 Diff） -->
          <template v-if="store.virtualSelectedKind === 'worktree'">
            <template v-if="store.mode === 'local'">
              <CommitWorkbench />
              <details class="wt-diff-details">
                <summary>完整工作区行级 Diff（全部 / 未暂存 / 已暂存）</summary>
                <div class="meta-line">
                  已暂存 {{ store.worktree?.staged ?? 0 }} · 未暂存 {{ store.worktree?.unstaged ?? 0 }} · 未跟踪 {{ store.worktree?.untracked ?? 0 }}
                </div>
                <div v-if="store.worktree?.truncated" class="meta-line" style="color:#fbbf24">
                  状态输出超过 4MiB 已截断，以上仅为部分统计，行级 Diff 与合并判断不受影响。
                </div>
                <div class="seg-group diff-scope-group">
                  <button class="seg-btn" :class="{ on: store.worktreeScope === 'all' }" @click="store.setWorktreeScope('all')">全部 (vs HEAD)</button>
                  <button class="seg-btn" :class="{ on: store.worktreeScope === 'unstaged' }" @click="store.setWorktreeScope('unstaged')">未暂存</button>
                  <button class="seg-btn" :class="{ on: store.worktreeScope === 'staged' }" @click="store.setWorktreeScope('staged')">已暂存</button>
                </div>
                <DiffViewer :diff="store.activeDiff" :loading="store.activeDiffLoading" :error="store.activeDiffError" />
                <div class="tip-box">外部执行 <code>git add</code>、<code>git stash</code> 或 <code>git commit</code> 后，监听 .git 变化会自动更新或移除这个虚线环节点。</div>
              </details>
            </template>
            <template v-else>
              <div class="msg-box">工作区未提交改动（虚拟节点）</div>
              <div class="meta-line">
                已暂存 {{ store.worktree?.staged ?? 0 }} · 未暂存 {{ store.worktree?.unstaged ?? 0 }} · 未跟踪 {{ store.worktree?.untracked ?? 0 }}
              </div>
              <div class="seg-group diff-scope-group">
                <button class="seg-btn" :class="{ on: store.worktreeScope === 'all' }" @click="store.setWorktreeScope('all')">全部 (vs HEAD)</button>
                <button class="seg-btn" :class="{ on: store.worktreeScope === 'unstaged' }" @click="store.setWorktreeScope('unstaged')">未暂存</button>
                <button class="seg-btn" :class="{ on: store.worktreeScope === 'staged' }" @click="store.setWorktreeScope('staged')">已暂存</button>
              </div>
              <DiffViewer :diff="store.activeDiff" :loading="store.activeDiffLoading" :error="store.activeDiffError" />
            </template>
          </template>

          <!-- Stash 虚拟节点 -->
          <template v-else-if="store.virtualSelectedKind === 'stash'">
            <div class="msg-box">{{ store.selectedStashInfo?.selector }} · {{ store.selectedStashInfo?.message || 'Stash 快照' }}</div>
            <div class="meta-line">{{ store.selectedStashInfo?.time ? formatTime(store.selectedStashInfo.time) : '' }}</div>
            <div v-if="store.selectedStashInfo?.baseSha" class="parents-box">
              <span class="muted-label">基提交</span>
              <a class="mono parent-link" @click="selectParent(store.selectedStashInfo!.baseSha!)">{{ store.selectedStashInfo.baseSha.slice(0, 7) }}</a>
            </div>
            <DiffViewer :diff="store.activeDiff" :loading="store.activeDiffLoading" :error="store.activeDiffError" />
          </template>

          <!-- 真实提交 -->
          <template v-else>
            <template v-if="detail">
              <div class="msg-box">{{ detail.message }}</div>
              <div class="meta-line">{{ detail.author }} <span v-if="detail.email">&lt;{{ detail.email }}&gt;</span></div>
              <div class="meta-line">{{ formatTime(detail.time) }}</div>
              <div v-if="detail.parents.length" class="parents-box">
                <span class="muted-label">父提交</span>
                <a v-for="p in detail.parents" :key="p" class="mono parent-link" @click="selectParent(p)">{{ p.slice(0, 7) }}</a>
              </div>
            </template>
            <template v-else>
              <div class="msg-box">{{ selectedLocal?.subject || '提交详情' }}</div>
              <div class="meta-line">{{ selectedLocal?.author }} · {{ selectedLocal ? formatTime(selectedLocal.time) : '' }}</div>
              <div v-if="!store.repoInfo" class="muted-box" style="margin-top:10px">打开本地真实仓库后可查看完整行级 Diff。</div>
            </template>

            <div v-if="store.mode === 'local'" class="pre-actions" style="margin-top:10px">
              <button class="mini-btn" title="以当前选中提交为起点新建分支，或为其打标签" @click="openBranchPanelAtSelected">以此为起点建分支 / 标签</button>
            </div>
            <DiffViewer v-if="store.mode === 'local'" :diff="store.activeDiff" :loading="store.activeDiffLoading" :error="store.activeDiffError" />
            <div class="tip-box">再按住 Shift 或单击另一个节点，进入双节点行级对比与合并冲突预检</div>
          </template>
        </template>

        <!-- 双选 -->
        <template v-else>
          <div class="sel-head">
            <span style="font-weight:600">双选对比</span>
            <div class="spacer"></div>
            <button class="mini-btn" @click="store.clearSelection()">清空</button>
          </div>
          <div v-for="(sha, idx) in store.selectedShas" :key="sha" class="pair-card">
            <span class="pair-order mono">{{ idx + 1 }}</span>
            <div style="min-width:0;flex:1">
              <div class="mono pair-sha">{{ displayShaLabel(sha) }}</div>
              <div class="pair-msg">{{ pairNodeSubject(sha) }}</div>
            </div>
          </div>

          <template v-if="!pairHasVirtual && store.mode === 'local'">
            <div class="seg-group diff-scope-group">
              <button class="seg-btn" :class="{ on: !store.compareThreeDot }" title="直接比较 ① 与 ② 的文件快照差异" @click="store.setCompareThreeDot(false)">两点对比 (①→②)</button>
              <button class="seg-btn" :class="{ on: store.compareThreeDot }" title="以两分支共同祖先为基准，看 ② 引入的全部改动" @click="store.setCompareThreeDot(true)">三点对比 (merge-base→②)</button>
            </div>
            <DiffViewer :diff="store.compareDiff" :loading="store.compareDiffLoading" :error="store.compareDiffError" />

            <div class="sec-head">三方合并预检（源分支合入目标分支）</div>
            <div class="pre-actions">
              <button class="mini-btn primary-mini" :disabled="store.precheckLoading" @click="store.runPrecheckSelected('2to1')">将 ② 合入 ①</button>
              <button class="mini-btn" :disabled="store.precheckLoading" @click="store.runPrecheckSelected('1to2')">将 ① 合入 ②</button>
            </div>
            <div class="muted-hint">预检结果弧直接画在星轨图上：绿色实线=无冲突，红色虚线=冲突；上方「分叉归因」卡已给出两侧自共同祖先以来的独有提交与高亮链路。</div>
          </template>
          <div v-else class="muted-box" style="margin-top:10px">
            双选包含工作区 / Stash 虚拟节点：请分别单击虚拟节点查看其行级 Diff，或选择两个真实提交做对比与合并预检。
          </div>
        </template>
      </aside>
    </main>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { open as openDialog } from '@tauri-apps/plugin-dialog'
import CommitGraph from './components/CommitGraph.vue'
import DiffViewer from './components/DiffViewer.vue'
import PrecheckList from './components/PrecheckList.vue'
import BranchPanel from './components/BranchPanel.vue'
import DivergenceCard from './components/DivergenceCard.vue'
import ConflictAttribution from './components/ConflictAttribution.vue'
import CommitWorkbench from './components/CommitWorkbench.vue'
import { WORKTREE_SHA } from './core/refresh'
import type { PrecheckItem } from './stores/graph'
import { useGraphStore } from './stores/graph'
import { isTauriRuntime } from './services/git'

const store = useGraphStore()
const graphRef = ref<InstanceType<typeof CommitGraph> | null>(null)
const LAST_REPO_STORAGE_KEY = 'commitorbit.lastRepoPath'
function readLastRepoPath(): string {
  try { return localStorage.getItem(LAST_REPO_STORAGE_KEY) || '' } catch { return '' }
}
const repoPath = ref(readLastRepoPath())
const widePanel = ref(false)
/** M5：选中工作区节点（提交工作台）时右栏自动加宽；其余面板仍由「加宽 Diff 栏」手动控制 */
const workbenchWide = computed(() => store.mode === 'local' && store.virtualSelectedKind === 'worktree')
const panelWide = computed(() => widePanel.value || workbenchWide.value)
const branchPanelOpen = ref(false)
const branchWrapRef = ref<HTMLDivElement | null>(null)
const branchPreset = ref<{ startPoint?: string; targetSha?: string } | null>(null)

function toggleBranchPanel() {
  branchPreset.value = null
  branchPanelOpen.value = !branchPanelOpen.value
}

function openBranchPanelAtSelected() {
  const sha = store.selectedCommit?.sha
  branchPreset.value = sha ? { startPoint: sha, targetSha: sha } : null
  branchPanelOpen.value = true
}

function onBranchSwitched(headSha: string | null) {
  branchPanelOpen.value = false
  if (headSha) graphRef.value?.focusSha(headSha)
}

function onDocPointerDown(e: PointerEvent) {
  if (!branchPanelOpen.value) return
  const target = e.target as Node | null
  if (branchWrapRef.value && target && !branchWrapRef.value.contains(target)) {
    branchPanelOpen.value = false
  }
}

onMounted(() => {
  document.addEventListener('pointerdown', onDocPointerDown)
  // 去掉默认模拟压测后，启动时自动恢复上次打开的本地真实仓库
  if (!store.repoInfo && repoPath.value && isTauriRuntime()) {
    void store.openRepo(repoPath.value)
  }
})
onBeforeUnmount(() => document.removeEventListener('pointerdown', onDocPointerDown))

const branchRefsAll = computed(() => store.refs.filter(r => r.kind === 'branch'))
const branchRefs = computed(() => branchRefsAll.value.slice(0, 40))
const maxLane = computed(() => (store.layout ? store.layout.maxLane : 0))
const selectedLocal = computed(() => (store.selectedShas.length === 1 ? store.commitMap.get(store.selectedShas[0]) : null))
const detail = computed(() => (store.selectedShas.length === 1 ? store.details[store.selectedShas[0]] : null))
const pairHasVirtual = computed(() => store.selectedShas.some(s => s === WORKTREE_SHA || s.startsWith('STASH-')))

const undoTooltip = computed(() => {
  if (!store.undoStack.length) {
    return '本次会话内暂无可撤销的 CommitOrbit 写操作（撤销栈仅保存在内存中，重启清空；不追踪外部终端操作）。'
  }
  return `下一步撤销：「${store.undoStack[0]?.label || ''}」。仅回退本工具发起的写操作；切回前做工作区保护，引用回退采用 update-ref CAS 校验。`
})

async function doUndo() {
  const info = await store.runUndoLast()
  if (info?.headSha) graphRef.value?.focusSha(info.headSha)
}

const selectedBadgeText = computed(() => {
  if (store.virtualSelectedKind === 'worktree') return '工作区'
  if (store.virtualSelectedKind === 'stash') return store.selectedStashInfo?.selector || 'stash'
  return store.selectedShas[0]?.slice(0, 7) || ''
})

function toggleOrientation() {
  store.switchOrientation(store.orientation === 'orbit' ? 'compact' : 'orbit')
}

function openPath(p: string) {
  const trimmed = p.trim()
  if (!trimmed) return
  repoPath.value = trimmed
  void store.openRepo(trimmed)
}

async function pickFolder() {
  if (!isTauriRuntime()) return
  const selected = await openDialog({ directory: true, multiple: false })
  if (typeof selected === 'string') {
    repoPath.value = selected
    void store.openRepo(selected)
  }
}

function locateBranch(sha: string) {
  store.selectSingle(sha)
  graphRef.value?.focusSha(sha)
}

function selectParent(sha: string) {
  store.selectSingle(sha)
  graphRef.value?.focusSha(sha)
}

function openWorktreeNode() {
  store.selectSingle(WORKTREE_SHA)
  graphRef.value?.focusSha(WORKTREE_SHA)
}

function openStashNode(virtualSha: string) {
  store.selectSingle(virtualSha)
  graphRef.value?.focusSha(virtualSha)
}

function displayShaLabel(sha: string) {
  if (sha === WORKTREE_SHA) return '工作区未提交'
  if (sha.startsWith('STASH-')) {
    const s = store.stashes.find(x => x.virtualSha === sha)
    return s?.selector || 'stash'
  }
  return sha.slice(0, 10)
}

function pairNodeSubject(sha: string) {
  if (sha === WORKTREE_SHA) return store.commits.find(c => c.sha === sha)?.subject || ''
  if (sha.startsWith('STASH-')) return store.commits.find(c => c.sha === sha)?.subject || ''
  return store.commitMap.get(sha)?.subject || ''
}

function swapPrecheckBranches() {
  const t = store.mergeTargetBranch
  store.mergeTargetBranch = store.mergeSourceBranch
  store.mergeSourceBranch = t
}

function onLocatePrecheck(item: PrecheckItem) {
  graphRef.value?.focusPair(item.sourceSha, item.targetSha)
}

function onFocusSha(sha: string) {
  store.selectSingle(sha)
  graphRef.value?.focusSha(sha)
}

function onDivergenceFocusPair(a: string, b: string) {
  graphRef.value?.focusPair(a, b)
}

function onDivergenceOpenCommit(sha: string) {
  store.selectSingle(sha)
  if (store.layout && store.layout.bySha.get(sha) !== undefined) graphRef.value?.focusSha(sha)
}

async function onPrecheckDivergence(item: PrecheckItem) {
  const res = await store.runDivergenceFor(item.sourceSha, item.targetSha, item.sourceLabel, item.targetLabel)
  if (res) graphRef.value?.focusPair(item.sourceSha, item.targetSha)
}

function onPrecheckFile(item: PrecheckItem, file: string) {
  widePanel.value = true
  void store.openFileConflictAttribution(item, file)
}

function formatTime(sec: number) {
  if (!sec) return ''
  return new Date(sec * 1000).toLocaleString('zh-CN', { hour12: false })
}
</script>

<style scoped>
.app-shell { display: flex; flex-direction: column; height: 100vh; width: 100vw; overflow: hidden; background: #0a0b0d; color: #dbe3ee; }
.topbar { display: flex; align-items: center; gap: 14px; padding: 10px 16px; border-bottom: 1px solid #1f2430; background: #101219; flex-wrap: wrap; }
.brand { display: flex; align-items: center; gap: 10px; padding-right: 6px; }
.brand-text { display: flex; align-items: baseline; gap: 6px; }
.brand-name { font-weight: 700; font-size: 15px; letter-spacing: 0.2px; color: #f1f5f9; }
.brand-sub { font-size: 12px; color: #5eead4; font-weight: 600; }
.toolbar { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.seg-group { display: flex; }
.seg-group .tb-btn:first-child { border-top-right-radius: 0; border-bottom-right-radius: 0; }
.seg-group .tb-btn:last-child { border-top-left-radius: 0; border-bottom-left-radius: 0; margin-left: -1px; }
.tb-btn { background: #171b24; color: #cbd5e1; border: 1px solid #2a3140; border-radius: 6px; padding: 6px 11px; font-size: 12px; cursor: pointer; transition: background 120ms, border-color 120ms; white-space: nowrap; }
.tb-btn:hover { border-color: #3f4b63; background: #1d2230; }
.tb-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.tb-btn.primary { border-color: rgba(43, 184, 168, 0.5); color: #5eead4; background: rgba(43, 184, 168, 0.1); }
.tb-btn.primary.active, .tb-btn.active { border-color: rgba(94, 234, 212, 0.55); color: #5eead4; background: rgba(43, 184, 168, 0.14); }
.tb-btn.accent { background: rgba(43, 184, 168, 0.16); border-color: rgba(43, 184, 168, 0.5); color: #5eead4; font-weight: 600; }
.tb-btn.accent:hover { background: rgba(43, 184, 168, 0.24); }
.tb-btn.wt-btn { border-color: rgba(251, 191, 36, 0.45); color: #fbbf24; background: rgba(251, 191, 36, 0.08); }
.sep { width: 1px; height: 20px; background: #262c3a; margin: 0 2px; }
.repo-box { display: flex; align-items: center; gap: 4px; }
.repo-input { width: 230px; background: #0c0e14; border: 1px solid #2a3140; color: #dbe3ee; border-radius: 6px; padding: 6px 10px; font-size: 12px; outline: none; }
.repo-input:focus { border-color: #2bb8a8; }
.branch-menu-wrap { position: relative; }
.undo-btn { display: inline-flex; align-items: center; gap: 5px; }
.undo-count { font-size: 10px; background: rgba(94, 234, 212, 0.14); color: #5eead4; border-radius: 8px; padding: 0 5px; line-height: 16px; }
.ops-notice { max-width: 420px; overflow: hidden; text-overflow: ellipsis; }
.ops-banner-text { white-space: pre-wrap; word-break: break-word; line-height: 1.55; }

.subbar { display: flex; align-items: center; gap: 12px; padding: 6px 16px; font-size: 12px; color: #94a3b8; border-bottom: 1px solid #191d26; background: #0c0e13; white-space: nowrap; overflow: hidden; }
.mode-badge { padding: 2px 8px; border-radius: 4px; font-size: 11px; font-weight: 600; flex-shrink: 0; }
.mode-badge.local { background: rgba(107, 143, 214, 0.16); color: #93b4f5; }
.live-badge { font-size: 11px; color: #34d399; background: rgba(52, 211, 153, 0.09); border: 1px solid rgba(52, 211, 153, 0.25); border-radius: 4px; padding: 1px 7px; flex-shrink: 0; }
.live-badge.paused { color: #94a3b8; background: rgba(148, 163, 184, 0.08); border-color: #2a3140; }
.sub-item b { color: #e2e8f0; }
.accent { color: #5eead4 !important; }
.muted { color: #64748b; }
.path-ellipsis { overflow: hidden; text-overflow: ellipsis; max-width: 260px; }
.spacer { flex: 1; }

.err-banner { display: flex; align-items: center; justify-content: space-between; background: rgba(248, 113, 113, 0.12); border-bottom: 1px solid rgba(248, 113, 113, 0.3); color: #fca5a5; padding: 8px 16px; font-size: 12.5px; }
.close-btn { background: none; border: none; color: #fca5a5; cursor: pointer; font-size: 14px; }

.main-area { flex: 1; min-height: 0; display: flex; }
.panel { width: 360px; flex-shrink: 0; border-left: 1px solid #1f2430; background: #101219; padding: 16px; overflow-y: auto; transition: width 140ms ease; }
.panel.wide { width: min(680px, 48vw); }
.p-title { margin: 0 0 8px; font-size: 15px; font-weight: 600; color: #f1f5f9; }
.p-desc { margin: 0 0 14px; font-size: 12px; line-height: 1.65; color: #8b98ac; }
.p-desc code { color: #5eead4; font-size: 11.5px; }
.stat-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 16px; }
.stat-card { background: #151924; border: 1px solid #232a3a; border-radius: 8px; padding: 10px; }
.sc-val { font-size: 18px; font-weight: 700; color: #5eead4; }
.sc-val small { font-size: 11px; font-weight: 400; color: #94a3b8; }
.sc-key { font-size: 11px; color: #8b98ac; margin-top: 3px; }
.sec-head { font-size: 12px; font-weight: 600; color: #cbd5e1; margin: 14px 0 8px; }

.pre-form { background: #131722; border: 1px solid #232a3a; border-radius: 8px; padding: 10px; }
.pre-field { margin-bottom: 8px; }
.pre-label { display: block; font-size: 11px; color: #8b98ac; margin-bottom: 4px; }
.pre-select { width: 100%; background: #0c0e14; border: 1px solid #2a3140; color: #e2e8f0; border-radius: 5px; padding: 6px 8px; font-size: 12px; outline: none; }
.pre-select:focus { border-color: #2bb8a8; }
.pre-actions { display: flex; align-items: center; gap: 8px; margin-top: 8px; flex-wrap: wrap; }
.muted-hint { font-size: 11px; color: #64748b; line-height: 1.55; margin-top: 8px; }

.branch-list { display: flex; flex-direction: column; gap: 2px; }
.branch-row { display: flex; align-items: center; gap: 7px; padding: 5px 7px; border-radius: 5px; cursor: pointer; font-size: 12px; }
.branch-row:hover { background: #1a202e; }
.br-dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
.br-name { color: #d7e0ee; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; flex: 1; }
.br-head { font-size: 9px; color: #5eead4; border: 1px solid rgba(94, 234, 212, 0.35); border-radius: 3px; padding: 0 3px; flex-shrink: 0; }
.br-sha { margin-left: auto; color: #64748b; font-size: 11px; flex-shrink: 0; }
.stash-tag { font-size: 10px; color: #fbbf24; background: rgba(251, 191, 36, 0.1); border-radius: 3px; padding: 1px 5px; flex-shrink: 0; }

.sel-head { display: flex; align-items: center; gap: 8px; margin-bottom: 12px; }
.sha-badge { background: rgba(43, 184, 168, 0.15); color: #5eead4; padding: 3px 8px; border-radius: 5px; font-weight: 700; font-size: 13px; }
.mini-btn { background: #1b2130; border: 1px solid #2d3648; color: #cbd5e1; border-radius: 4px; padding: 4px 10px; font-size: 11.5px; cursor: pointer; }
.mini-btn:hover:not(:disabled) { border-color: #4b5b7a; background: #232b3d; }
.mini-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.primary-mini { border-color: rgba(43, 184, 168, 0.5); color: #5eead4; background: rgba(43, 184, 168, 0.1); }
.msg-box { font-size: 13px; line-height: 1.55; color: #eef2f7; background: #151924; border: 1px solid #232a3a; border-radius: 7px; padding: 10px; margin-bottom: 8px; word-break: break-word; white-space: pre-wrap; max-height: 140px; overflow-y: auto; }
.meta-line { font-size: 11.5px; color: #8b98ac; margin-top: 4px; }
.parents-box { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-top: 10px; font-size: 11px; }
.muted-label { color: #64748b; }
.parent-link { color: #5eead4; cursor: pointer; background: rgba(43,184,168,.08); padding: 2px 6px; border-radius: 4px; }
.muted-box { font-size: 12px; color: #64748b; line-height: 1.6; padding: 8px 10px; border-radius: 6px; background: rgba(255,255,255,.02); }
.tip-box { margin-top: 14px; font-size: 11.5px; color: #7dd3c8; background: rgba(43,184,168,.07); border: 1px solid rgba(43,184,168,.18); border-radius: 6px; padding: 8px 10px; line-height: 1.5; }
.tip-box code { color: #5eead4; font-size: 11px; }
.diff-scope-group { margin-top: 12px; width: 100%; }
.seg-btn { flex: 1; background: #171b24; border: 1px solid #2a3140; color: #cbd5e1; font-size: 11.5px; padding: 6px 6px; cursor: pointer; }
.seg-btn:first-child { border-radius: 6px 0 0 6px; }
.seg-btn:last-child { border-radius: 0 6px 6px 0; }
.seg-btn + .seg-btn { margin-left: -1px; }
.seg-btn:hover { background: #1d2230; }
.seg-btn.on { background: rgba(43, 184, 168, 0.16); color: #5eead4; border-color: rgba(43, 184, 168, 0.5); position: relative; z-index: 1; }
.pair-card { display: flex; align-items: center; gap: 10px; background: #151924; border: 1px solid #283244; border-radius: 8px; padding: 9px 10px; margin-bottom: 8px; }
.pair-order { width: 22px; height: 22px; border-radius: 50%; background: #0f3d38; color: #5eead4; border: 1px solid #5eead4; display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: 12px; flex-shrink: 0; }
.pair-sha { font-size: 12.5px; color: #e2e8f0; font-weight: 600; }
.pair-msg { font-size: 11px; color: #8b98ac; margin-top: 3px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wt-diff-details { margin-top: 10px; border-top: 1px solid #1f2430; padding-top: 8px; }
.wt-diff-details > summary { cursor: pointer; font-size: 11.5px; color: #94a3b8; outline: none; user-select: none; }
.wt-diff-details > summary:hover { color: #cbd5e1; }
.wt-diff-details[open] > summary { margin-bottom: 8px; color: #cbd5e1; }
</style>
