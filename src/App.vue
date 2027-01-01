<template>
  <div class="app-shell">
    <header class="topbar">
      <div class="brand">
        <img class="brand-mark" :src="brandMark" width="28" height="28" alt="" aria-hidden="true" />
        <div class="brand-text">
          <span class="brand-name">CommitOrbit</span>
          <span class="brand-sub">星轨</span>
        </div>
      </div>

      <div class="tb-group">
        <input
          v-model="repoPath"
          class="repo-input mono"
          placeholder="输入本地 Git 仓库路径，如 E:\commitorbit"
          aria-label="本地 Git 仓库路径"
          @keyup.enter="openPath(repoPath)"
        />
        <button class="tb-btn" title="选择本地仓库目录" @click="pickFolder">
          <Icon name="folder" :size="15" />浏览
        </button>
        <button class="tb-btn accent" :disabled="store.loading" @click="openPath(repoPath)">
          {{ store.loading ? '打开中…' : '打开仓库' }}
        </button>
      </div>

      <template v-if="store.repoInfo">
        <div class="tb-group">
          <button
            class="tb-btn"
            :class="{ on: store.liveWatch }"
            :title="store.liveWatch ? '正在监听 .git 变化，点击暂停自动同步' : '自动监听已暂停，点击恢复'"
            @click="store.toggleLiveWatch()"
          >
            <Icon :name="store.liveWatch ? 'pause' : 'play'" :size="15" />{{ store.liveWatch ? '监听中' : '恢复监听' }}
          </button>
          <button class="tb-btn" :disabled="store.syncing" title="立即重新读取仓库状态" @click="store.performRefresh(false)">
            <Icon name="refresh" :size="15" />{{ store.syncing ? '同步中…' : '同步' }}
          </button>
          <button
            v-if="store.worktree?.hasChanges"
            class="tb-btn wt-btn"
            :title="store.worktree.truncated ? '工作区状态输出超过 4MiB 已截断，数量仅为部分统计；点击聚焦并查看未提交 Diff' : '聚焦并查看未提交工作区行级 Diff'"
            @click="openWorktreeNode"
          >
            未提交改动 {{ store.worktree.truncated ? '≥' : '' }}{{ store.worktree.staged + store.worktree.unstaged + store.worktree.untracked }}{{ store.worktree.truncated ? ' · 已截断' : '' }}
          </button>
        </div>

        <div class="tb-group">
          <div ref="branchWrapRef" class="branch-menu-wrap">
            <button
              class="tb-btn"
              :class="{ active: branchPanelOpen }"
              :disabled="!store.repoInfo"
              title="本地分支切换、新建分支、新建标签"
              @click="toggleBranchPanel"
            >
              <Icon name="branch" :size="15" />{{ store.repoInfo?.headBranch || '游离 HEAD' }}
              <Icon name="chevron-down" :size="14" :stroke-width="2" />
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
            <Icon name="undo" :size="15" />撤销<span v-if="store.undoStack.length" class="undo-count">{{ store.undoStack.length }}</span>
          </button>
        </div>
      </template>

      <div class="tb-group">
        <button
          class="tb-btn"
          :title="store.orientation === 'orbit' ? '当前为横向星轨，点击切换为纵向紧凑布局' : '当前为纵向紧凑，点击切换为横向星轨布局'"
          @click="toggleOrientation"
        >
          <Icon :name="store.orientation === 'orbit' ? 'rows' : 'orbit'" :size="15" />{{ store.orientation === 'orbit' ? '纵向紧凑' : '横向星轨' }}
        </button>
        <button class="tb-btn" title="把镜头移回最新提交" @click="graphRef?.resetView()">
          <Icon name="locate" :size="15" />回到最新
        </button>
        <button class="tb-btn" title="清除手动拖拽的节点偏移，恢复自动排布" @click="graphRef?.clearOffsets()">
          <Icon name="reset" :size="15" />重置排布
        </button>
        <button
          class="tb-btn"
          :class="{ on: panelWide }"
          title="加宽右侧面板（选中工作区节点时自动加宽）"
          @click="widePanel = !widePanel"
        >
          <Icon name="panel" :size="15" />{{ widePanel ? '恢复窄栏' : workbenchWide ? '已自动加宽' : '加宽面板' }}
        </button>
      </div>
    </header>

    <div class="subbar">
      <span class="mode-badge local">{{ store.repoInfo ? '本地真实仓库' : '未打开仓库' }}</span>
      <span v-if="store.repoInfo" class="live-badge" :class="{ paused: !store.liveWatch }">
        <i class="live-dot"></i>{{ store.liveWatch ? '实时监听中' : '自动监听已暂停' }}
      </span>
      <span v-if="store.repoInfo" class="mono sub-item path-ellipsis" :title="store.repoInfo.path">{{ store.repoInfo.path }}</span>
      <span v-if="store.lastSyncText && store.repoInfo" class="sub-item accent">{{ store.lastSyncText }}</span>
      <span v-if="store.opsNotice && store.repoInfo" class="sub-item accent ops-notice" :title="store.opsNotice">{{ store.opsNotice }}</span>
      <div class="spacer"></div>
      <span class="sub-item">分支/标签 <b>{{ store.refs.length }}</b></span>
      <span class="sub-item">已加载 <b>{{ store.totalLoaded.toLocaleString() }}</b></span>
      <span v-if="store.repoInfo" class="sub-item">HEAD <b>{{ store.repoInfo?.headBranch || 'detached' }}</b></span>
      <span class="sub-item sub-hint" :title="CANVAS_HINT">{{ CANVAS_HINT }}</span>
    </div>

    <div v-if="store.errorMsg" class="err-banner">
      <Icon name="alert" :size="15" />
      <span class="err-text">{{ store.errorMsg }}</span>
      <button class="close-btn" title="关闭提示" aria-label="关闭提示" @click="store.errorMsg = ''"><Icon name="close" :size="14" /></button>
    </div>
    <div v-if="store.opsError && !branchPanelOpen" class="err-banner">
      <Icon name="alert" :size="15" />
      <span class="err-text ops-banner-text">{{ store.opsError }}</span>
      <button class="close-btn" title="关闭提示" aria-label="关闭提示" @click="store.opsError = ''"><Icon name="close" :size="14" /></button>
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
              <button class="mini-btn" title="交换源与目标" @click="swapPrecheckBranches"><Icon name="swap" :size="13" />互换方向</button>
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
              <i class="br-dot" :style="{ background: b.name === store.defaultBranch ? 'var(--lane-main)' : 'var(--lane-alt)' }"></i>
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
                <div v-if="store.worktree?.truncated" class="meta-line warn-text">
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
              <div v-if="!store.repoInfo" class="muted-box mt-4">打开本地真实仓库后可查看完整行级 Diff。</div>
            </template>

            <div v-if="store.mode === 'local'" class="pre-actions">
              <button class="mini-btn" title="以当前选中提交为起点新建分支，或为其打标签" @click="openBranchPanelAtSelected">以此为起点建分支 / 标签</button>
            </div>
            <DiffViewer v-if="store.mode === 'local'" :diff="store.activeDiff" :loading="store.activeDiffLoading" :error="store.activeDiffError" />
            <div class="tip-box">再按住 Shift 或单击另一个节点，进入双节点行级对比与合并冲突预检</div>
          </template>
        </template>

        <!-- 双选 -->
        <template v-else>
          <div class="sel-head">
            <span class="sel-title">双选对比</span>
            <div class="spacer"></div>
            <button class="mini-btn" @click="store.clearSelection()">清空</button>
          </div>
          <div v-for="(sha, idx) in store.selectedShas" :key="sha" class="pair-card">
            <span class="pair-order mono">{{ idx + 1 }}</span>
            <div class="pair-body">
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
          <div v-else class="muted-box mt-4">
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
import brandMark from './assets/brand-mark.svg'
import Icon from './components/Icon.vue'
import { WORKTREE_SHA } from './core/refresh'
import type { PrecheckItem } from './stores/graph'
import { useGraphStore } from './stores/graph'
import { isTauriRuntime } from './services/git'

const CANVAS_HINT = '滚轮缩放 · 空白拖动平移 · 拖节点自由排布 · 单击看行级 Diff · Shift/连点双选对比'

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
.app-shell { display: flex; flex-direction: column; height: 100vh; width: 100vw; overflow: hidden; background: var(--bg-app); color: var(--text-secondary); }

/* ── 顶栏：按「仓库 / 同步 / 引用 / 视图」分组，组内 6px、组间 16px ── */
.topbar { display: flex; align-items: center; gap: var(--sp-3) var(--sp-6); padding: var(--sp-3) var(--sp-6); background: var(--bg-surface); border-bottom: 1px solid var(--border); flex-wrap: wrap; }
.brand { display: flex; align-items: center; gap: var(--sp-3); flex: none; }
.brand-mark { display: block; flex: none; border-radius: 6px; }
.brand-text { display: flex; align-items: baseline; gap: var(--sp-2); }
.brand-name { font-weight: 700; font-size: var(--fs-2xl); letter-spacing: 0.2px; color: var(--text-primary); }
.brand-sub { font-size: var(--fs-md); color: var(--accent-bright); font-weight: 600; }
.tb-group { display: flex; align-items: center; gap: var(--sp-2); flex: 0 1 auto; min-width: 0; }
.repo-input { flex: 0 1 240px; min-width: 150px; width: auto; }
.branch-menu-wrap { position: relative; }
.undo-count { font-size: var(--fs-2xs); background: var(--accent-soft); color: var(--accent-bright); border-radius: var(--r-pill); padding: 0 5px; line-height: 16px; }

/* 开关型按钮：开启时描边与文字变青，不抢主操作的填充 */
.tb-btn.on { color: var(--accent-bright); border-color: var(--accent-border); background: transparent; }
.tb-btn.on:hover:not(:disabled) { background: var(--accent-soft); }
/* 下拉展开中：中性按下态 */
.tb-btn.active { color: var(--text-primary); background: var(--bg-control-hover); border-color: var(--border-hover); }
/* 未提交改动：琥珀语义，与图上虚线环同色 */
.tb-btn.wt-btn { color: var(--warn); border-color: var(--line-warn); background: var(--tint-warn); }
.tb-btn.wt-btn:hover:not(:disabled) { background: rgba(251, 191, 36, 0.16); border-color: rgba(251, 191, 36, 0.6); }

/* ── 状态条：左侧状态、右侧读数，长内容一律省略号而不是被窗口裁切 ── */
.subbar { display: flex; align-items: center; gap: var(--sp-4); min-height: 30px; padding: var(--sp-2) var(--sp-6); font-size: var(--fs-md); color: var(--text-tertiary); background: var(--bg-sunken); border-bottom: 1px solid var(--border-subtle); white-space: nowrap; overflow: hidden; }
.mode-badge { padding: 2px var(--sp-3); border-radius: var(--r-xs); font-size: var(--fs-xs); font-weight: 600; flex: none; }
.mode-badge.local { background: var(--tint-info); color: var(--info); }
.live-badge { display: inline-flex; align-items: center; gap: var(--sp-2); font-size: var(--fs-xs); color: var(--success); background: var(--tint-success); border: 1px solid var(--line-success); border-radius: var(--r-xs); padding: 1px 7px; flex: none; }
.live-badge.paused { color: var(--text-tertiary); background: rgba(148, 163, 184, 0.08); border-color: var(--border-strong); }
.live-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; flex: none; }
.sub-item { flex: none; }
.sub-item b { color: var(--text-secondary); font-weight: 600; }
.accent { color: var(--accent-bright) !important; }
.muted { color: var(--text-muted); }
.spacer { flex: 1; }
.path-ellipsis { flex: 0 1 auto; min-width: 48px; overflow: hidden; text-overflow: ellipsis; }
.ops-notice { max-width: 420px; overflow: hidden; text-overflow: ellipsis; }
.sub-hint { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; color: var(--text-muted); }
@media (max-width: 1180px) { .sub-hint { display: none; } }

.err-banner { display: flex; align-items: flex-start; gap: var(--sp-3); background: var(--tint-danger); border-bottom: 1px solid var(--line-danger); color: var(--danger-text); padding: var(--sp-3) var(--sp-6); font-size: var(--fs-lg); }
.err-banner .co-icon { margin-top: 2px; }
.err-text { flex: 1; min-width: 0; line-height: 1.55; }
.ops-banner-text { white-space: pre-wrap; word-break: break-word; }
.close-btn { display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; flex: none; background: none; border: none; border-radius: var(--r-xs); color: inherit; cursor: pointer; opacity: 0.75; }
.close-btn:hover { opacity: 1; background: var(--tint-danger); }

.main-area { flex: 1; min-height: 0; display: flex; }
.panel { width: clamp(320px, 25vw, 372px); flex: none; background: var(--bg-surface); border-left: 1px solid var(--border); padding: var(--sp-6); overflow-y: auto; transition: width 140ms var(--ease); }
.panel.wide { width: min(680px, 50vw); }
@media (max-width: 1180px) {
  .panel { width: 320px; padding: var(--sp-5); }
  .panel.wide { width: min(560px, 56vw); }
}
.p-title { margin: 0 0 var(--sp-2); font-size: var(--fs-2xl); font-weight: 600; color: var(--text-primary); }
.p-desc { margin: 0 0 var(--sp-5); font-size: var(--fs-md); line-height: 1.7; color: var(--text-tertiary); }
.p-desc code { font-family: var(--font-mono); color: var(--accent-bright); font-size: var(--fs-sm); }
.stat-grid { display: grid; grid-template-columns: 1fr 1fr; gap: var(--sp-3); margin-bottom: var(--sp-5); }
.stat-card { background: var(--bg-card); border: 1px solid var(--border); border-radius: var(--r-md); padding: var(--sp-4) var(--sp-5); }
.sc-val { font-size: 19px; font-weight: 700; line-height: 1.2; color: var(--accent-bright); }
.sc-val small { font-size: var(--fs-xs); font-weight: 400; color: var(--text-tertiary); margin-left: 2px; }
.sc-key { font-size: var(--fs-xs); color: var(--text-tertiary); margin-top: 3px; }
/* 分节标题：文字 + 一条发丝线，靠对齐与留白分组，不额外加背景 */
.sec-head { display: flex; align-items: center; gap: var(--sp-3); font-size: var(--fs-md); font-weight: 600; color: var(--text-secondary); margin: var(--sp-6) 0 var(--sp-3); }
.sec-head::after { content: ''; flex: 1; height: 1px; background: var(--border-subtle); }

.pre-form { background: var(--bg-card); border: 1px solid var(--border); border-radius: var(--r-md); padding: var(--sp-5); }
.pre-field + .pre-field { margin-top: var(--sp-3); }
.pre-label { display: block; font-size: var(--fs-xs); color: var(--text-tertiary); margin-bottom: var(--sp-1); }
.pre-actions { display: flex; align-items: center; gap: var(--sp-3); margin-top: var(--sp-4); flex-wrap: wrap; }
.muted-hint { font-size: var(--fs-xs); color: var(--text-muted); line-height: 1.65; margin-top: var(--sp-3); }

.branch-list { display: flex; flex-direction: column; gap: 2px; }
.branch-row { display: flex; align-items: center; gap: var(--sp-3); padding: var(--sp-2) var(--sp-3); border-radius: var(--r-sm); cursor: pointer; font-size: var(--fs-md); transition: background var(--dur) var(--ease); }
.branch-row:hover { background: var(--bg-card-hover); }
.br-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; }
.br-name { color: var(--text-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; flex: 1; }
.br-head { font-size: 9.5px; color: var(--accent-bright); border: 1px solid rgba(94, 234, 212, 0.35); border-radius: var(--r-xs); padding: 0 4px; flex: none; }
.br-sha { color: var(--text-muted); font-size: var(--fs-xs); flex: none; }
.stash-tag { font-size: var(--fs-2xs); color: var(--warn); background: var(--tint-warn); border-radius: var(--r-xs); padding: 1px 5px; flex: none; }

.sel-head { display: flex; align-items: center; gap: var(--sp-3); margin-bottom: var(--sp-5); }
.sel-title { font-size: var(--fs-lg); font-weight: 600; color: var(--text-primary); }
.pair-body { min-width: 0; flex: 1; }
.sha-badge { background: var(--accent-soft); color: var(--accent-bright); padding: 3px var(--sp-3); border-radius: var(--r-sm); font-weight: 700; font-size: var(--fs-xl); }
.msg-box { font-size: var(--fs-xl); line-height: 1.6; color: var(--text-primary); background: var(--bg-card); border: 1px solid var(--border); border-radius: var(--r-md); padding: var(--sp-4) var(--sp-5); margin-bottom: var(--sp-3); word-break: break-word; white-space: pre-wrap; max-height: 140px; overflow-y: auto; }
.meta-line { font-size: var(--fs-sm); color: var(--text-tertiary); margin-top: var(--sp-1); }
.warn-text { color: var(--warn); }
.parents-box { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sp-2); margin-top: var(--sp-4); font-size: var(--fs-xs); }
.muted-label { color: var(--text-muted); }
.parent-link { color: var(--accent-bright); cursor: pointer; background: var(--accent-soft); padding: 2px var(--sp-2); border-radius: var(--r-xs); }
.parent-link:hover { background: var(--tint-accent-strong); }
.muted-box { font-size: var(--fs-md); color: var(--text-muted); line-height: 1.65; padding: var(--sp-3) var(--sp-4); border-radius: var(--r-sm); background: rgba(255, 255, 255, 0.02); border: 1px dashed var(--border); }
.tip-box { margin-top: var(--sp-5); font-size: var(--fs-sm); color: var(--accent-dim); background: var(--tint-accent); border: 1px solid var(--line-accent); border-radius: var(--r-sm); padding: var(--sp-3) var(--sp-4); line-height: 1.6; }
.tip-box code { font-family: var(--font-mono); color: var(--accent-bright); font-size: var(--fs-xs); }

.seg-group { display: flex; }
.diff-scope-group { margin-top: var(--sp-5); width: 100%; }
.seg-btn { flex: 1; border-radius: 0; }
.seg-btn:first-child { border-radius: var(--r-sm) 0 0 var(--r-sm); }
.seg-btn:last-child { border-radius: 0 var(--r-sm) var(--r-sm) 0; }
.seg-btn + .seg-btn { margin-left: -1px; }
.seg-btn.on { background: var(--accent-soft); color: var(--accent-bright); border-color: var(--accent-border); position: relative; z-index: 1; }
.pair-card { display: flex; align-items: center; gap: var(--sp-4); background: var(--bg-card); border: 1px solid var(--border); border-radius: var(--r-md); padding: var(--sp-3) var(--sp-4); margin-bottom: var(--sp-3); }
.pair-order { width: 22px; height: 22px; border-radius: 50%; background: #0f3d38; color: var(--accent-bright); border: 1px solid var(--accent-bright); display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: var(--fs-md); flex: none; }
.pair-sha { font-size: var(--fs-lg); color: var(--text-primary); font-weight: 600; }
.pair-msg { font-size: var(--fs-xs); color: var(--text-tertiary); margin-top: 3px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wt-diff-details { margin-top: var(--sp-4); border-top: 1px solid var(--border); padding-top: var(--sp-3); }
.wt-diff-details > summary { cursor: pointer; font-size: var(--fs-sm); color: var(--text-tertiary); outline: none; user-select: none; }
.wt-diff-details > summary:hover { color: var(--text-secondary); }
.wt-diff-details[open] > summary { margin-bottom: var(--sp-3); color: var(--text-secondary); }
</style>
