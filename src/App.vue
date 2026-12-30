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
        <div class="seg-group">
          <button class="tb-btn primary" :class="{ active: store.mode === 'benchmark' && store.totalLoaded === 100000 }" @click="runBenchmark">
            10 万星轨压测
          </button>
          <button class="tb-btn" :disabled="store.loading" title="验证增量布局稳定性（老节点零位移）" @click="appendBenchmark">
            +5 万增量
          </button>
        </div>

        <div class="sep"></div>

        <div class="repo-box">
          <input
            v-model="repoPath"
            class="repo-input mono"
            placeholder="输入本地 Git 仓库路径，如 E:\IDEA\codehub"
            @keyup.enter="openPath(repoPath)"
          />
          <button class="tb-btn" @click="pickFolder">浏览…</button>
          <button class="tb-btn accent" :disabled="store.loading" @click="openPath(repoPath)">
            {{ store.loading ? '打开中…' : '打开仓库' }}
          </button>
        </div>

        <div class="sep"></div>

        <button class="tb-btn" @click="toggleOrientation">
          {{ store.orientation === 'orbit' ? '切换纵向紧凑' : '切换横向星轨' }}
        </button>
        <button class="tb-btn" @click="graphRef?.resetView()">回到最新</button>
        <button class="tb-btn" @click="graphRef?.clearOffsets()">重置排布</button>
      </div>
    </header>

    <div class="subbar">
      <span class="mode-badge" :class="store.mode">{{ store.mode === 'benchmark' ? '模拟星图' : '本地真实仓库' }}</span>
      <span v-if="store.repoInfo" class="mono sub-item">{{ store.repoInfo.path }}</span>
      <span class="sub-item">分支/标签：{{ store.refs.length }}</span>
      <span class="sub-item">已加载节点：<b>{{ store.totalLoaded.toLocaleString() }}</b></span>
      <span class="sub-item">数据准备：{{ store.metrics.dataMs }}ms</span>
      <span v-if="store.metrics.lastPageMs" class="sub-item accent">最近翻页：{{ store.metrics.lastPageMs }}ms</span>
      <div class="spacer"></div>
      <span class="sub-item muted">操作：滚轮缩放 · 空白拖动平移 · 拖动节点自由排布 · 单击选中 · Shift/连点双选对比</span>
    </div>

    <div v-if="store.errorMsg" class="err-banner">
      <span>{{ store.errorMsg }}</span>
      <button class="close-btn" @click="store.errorMsg = ''">✕</button>
    </div>

    <main class="main-area">
      <CommitGraph ref="graphRef" />

      <aside class="panel">
        <!-- 未选中 -->
        <template v-if="store.selectedShas.length === 0">
          <h3 class="p-title">提交星轨工作台</h3>
          <p class="p-desc">
            底层采用固定视口 Canvas 分层绘制 + 虚拟标签池，上方只渲染屏幕内的星轨；提交在数据库外按拓扑与分支泳道排布，支持无限向更早历史延伸。
          </p>

          <div class="stat-grid">
            <div class="stat-card"><div class="sc-val mono">{{ store.metrics.layoutMs }}<small> ms</small></div><div class="sc-key">泳道布局耗时</div></div>
            <div class="stat-card"><div class="sc-val mono">{{ store.metrics.dataMs }}<small> ms</small></div><div class="sc-key">数据遍历/生成</div></div>
            <div class="stat-card"><div class="sc-val mono">{{ maxLane + 1 }}</div><div class="sc-key">活跃泳道数</div></div>
            <div class="stat-card"><div class="sc-val mono">{{ store.links.length }}</div><div class="sc-key">关系连线</div></div>
          </div>

          <div class="sec-head">分支引用</div>
          <div class="branch-list">
            <div
              v-for="b in branchRefs"
              :key="b.fullName"
              class="branch-row"
              :title="'点击定位到 ' + b.sha.slice(0, 7)"
              @click="locateBranch(b.sha)"
            >
              <i class="br-dot" :style="{ background: b.name === store.defaultBranch ? '#2bb8a8' : '#6b8fd6' }"></i>
              <span class="br-name mono">{{ b.name }}</span>
              <span v-if="b.isHead" class="br-head">HEAD</span>
              <span class="mono br-sha">{{ b.sha.slice(0, 7) }}</span>
            </div>
            <div v-if="!branchRefs.length" class="muted-box">暂无分支</div>
          </div>
        </template>

        <!-- 单选 -->
        <template v-else-if="store.selectedShas.length === 1">
          <div class="sel-head">
            <span class="sha-badge mono">{{ store.selectedShas[0].slice(0, 7) }}</span>
            <div class="spacer"></div>
            <button class="mini-btn" title="聚焦此提交" @click="graphRef?.focusSha(store.selectedShas[0])">定位</button>
            <button class="mini-btn" @click="store.clearSelection()">取消</button>
          </div>

          <template v-if="detail">
            <div class="msg-box">{{ detail.message }}</div>
            <div class="meta-line">{{ detail.author }} <span v-if="detail.email">&lt;{{ detail.email }}&gt;</span></div>
            <div class="meta-line">{{ formatTime(detail.time) }}</div>

            <div v-if="detail.parents.length" class="parents-box">
              <span class="muted-label">父提交</span>
              <a v-for="p in detail.parents" :key="p" class="mono parent-link" @click="selectParent(p)">{{ p.slice(0, 7) }}</a>
            </div>

            <div class="sec-head">
              变更文件（{{ detail.files.length }}）
            </div>
            <div v-if="detail.files.length" class="file-list">
              <div v-for="f in detail.files" :key="f.path" class="file-row">
                <span class="f-tag" :class="'ft-' + f.changeType.toLowerCase()">{{ f.changeType }}</span>
                <span class="mono f-path" :title="f.path">{{ f.path }}</span>
              </div>
            </div>
            <div v-else class="muted-box">此提交无文件级变更或信息加载中</div>
          </template>
          <template v-else>
            <div class="msg-box">{{ selectedLocal?.subject || '提交详情' }}</div>
            <div class="meta-line">{{ selectedLocal?.author }} · {{ selectedLocal ? formatTime(selectedLocal.time) : '' }}</div>
            <div class="muted-box" style="margin-top:14px">
              模拟压测数据为内存生成的拓扑，无磁盘对象库；打开本地真实仓库后可查看完整变更文件列表。
            </div>
          </template>

          <div class="tip-box">再按住 Shift 或单击另一个节点，进入双节点对比模式</div>
        </template>

        <!-- 双选 -->
        <template v-else>
          <div class="sel-head">
            <span style="font-weight:600">对比两个提交</span>
            <div class="spacer"></div>
            <button class="mini-btn" @click="store.clearSelection()">清空</button>
          </div>
          <div v-for="(sha, idx) in store.selectedShas" :key="sha" class="pair-card">
            <span class="pair-order mono">{{ idx + 1 }}</span>
            <div style="min-width:0;flex:1">
              <div class="mono pair-sha">{{ sha.slice(0, 10) }}</div>
              <div class="pair-msg">{{ store.commitMap.get(sha)?.subject }}</div>
            </div>
          </div>
          <div class="msg-box" style="margin-top:10px">
            图上琥珀色虚线弧即 {{ store.mode === 'local' ? '两提交对比方向（先选为 base，后选为 head）' : 'PR/对比关系预览' }}。点击右侧任一提交详情页可进一步对比文件。
          </div>
          <div v-if="compareFilesSummary" class="muted-box" style="margin-top:8px">{{ compareFilesSummary }}</div>
          <div class="tip-box">M2 路线：在这里接入三方合并冲突预检（红/绿弧直接标在星轨上）与完整 Diff 视图。</div>
        </template>
      </aside>
    </main>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { open as openDialog } from '@tauri-apps/plugin-dialog'
import CommitGraph from './components/CommitGraph.vue'
import { useGraphStore } from './stores/graph'
import { isTauriRuntime } from './services/git'

const store = useGraphStore()
const graphRef = ref<InstanceType<typeof CommitGraph> | null>(null)
const repoPath = ref('')


const branchRefs = computed(() => store.refs.filter(r => r.kind === 'branch').slice(0, 40))
const maxLane = computed(() => (store.layout ? store.layout.maxLane : 0))
const selectedLocal = computed(() => (store.selectedShas.length === 1 ? store.commitMap.get(store.selectedShas[0]) : null))
const detail = computed(() => (store.selectedShas.length === 1 ? store.details[store.selectedShas[0]] : null))
const compareFilesSummary = computed(() => {
  if (store.selectedShas.length !== 2) return ''
  const d1 = store.details[store.selectedShas[0]]
  const d2 = store.details[store.selectedShas[1]]
  if (!d1 || !d2) return '提交文件详情加载中…'
  return `节点 1 变更 ${d1.files.length} 个文件，节点 2 变更 ${d2.files.length} 个文件`
})

function runBenchmark() {
  store.loadBenchmark(100000)
}

function appendBenchmark() {
  const base = store.mode === 'benchmark' ? store.totalLoaded : 100000
  if (store.mode !== 'benchmark') {
    store.loadBenchmark(150000)
    return
  }
  store.loadBenchmark(base + 50000, true)
}

function toggleOrientation() {
  store.switchOrientation(store.orientation === 'orbit' ? 'compact' : 'orbit')
}

function openPath(p: string) {
  const trimmed = p.trim()
  if (!trimmed) return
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
  graphRef.value?.focusSha(sha)
  store.selectedShas = [sha]
}

function selectParent(sha: string) {
  store.toggleSelect(sha, false)
  graphRef.value?.focusSha(sha)
}

function formatTime(sec: number) {
  if (!sec) return ''
  return new Date(sec * 1000).toLocaleString('zh-CN', { hour12: false })
}
</script>

<style scoped>
.app-shell { display: flex; flex-direction: column; height: 100vh; width: 100vw; overflow: hidden; background: #0a0b0d; color: #dbe3ee; }
.topbar { display: flex; align-items: center; gap: 16px; padding: 10px 16px; border-bottom: 1px solid #1f2430; background: #101219; flex-wrap: wrap; }
.brand { display: flex; align-items: center; gap: 10px; padding-right: 6px; }
.brand-text { display: flex; align-items: baseline; gap: 6px; }
.brand-name { font-weight: 700; font-size: 15px; letter-spacing: 0.2px; color: #f1f5f9; }
.brand-sub { font-size: 12px; color: #5eead4; font-weight: 600; }
.toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.seg-group { display: flex; }
.seg-group .tb-btn:first-child { border-top-right-radius: 0; border-bottom-right-radius: 0; }
.seg-group .tb-btn:last-child { border-top-left-radius: 0; border-bottom-left-radius: 0; margin-left: -1px; }
.tb-btn { background: #171b24; color: #cbd5e1; border: 1px solid #2a3140; border-radius: 6px; padding: 6px 11px; font-size: 12px; cursor: pointer; transition: background 120ms, border-color 120ms; white-space: nowrap; }
.tb-btn:hover { border-color: #3f4b63; background: #1d2230; }
.tb-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.tb-btn.primary { border-color: rgba(43, 184, 168, 0.5); color: #5eead4; background: rgba(43, 184, 168, 0.1); }
.tb-btn.accent { background: #1d6e65; border-color: #268d82; color: #fff; font-weight: 600; }
.tb-btn.accent:hover { background: #238077; }
.sep { width: 1px; height: 20px; background: #262c3a; margin: 0 2px; }
.repo-box { display: flex; align-items: center; gap: 4px; }
.repo-input { width: 250px; background: #0c0e14; border: 1px solid #2a3140; color: #dbe3ee; border-radius: 6px; padding: 6px 10px; font-size: 12px; outline: none; }
.repo-input:focus { border-color: #2bb8a8; }

.subbar { display: flex; align-items: center; gap: 14px; padding: 6px 16px; font-size: 12px; color: #94a3b8; border-bottom: 1px solid #191d26; background: #0c0e13; white-space: nowrap; overflow: hidden; }
.mode-badge { padding: 2px 8px; border-radius: 4px; font-size: 11px; font-weight: 600; }
.mode-badge.benchmark { background: rgba(43, 184, 168, 0.12); color: #5eead4; }
.mode-badge.local { background: rgba(107, 143, 214, 0.16); color: #93b4f5; }
.sub-item b { color: #e2e8f0; }
.accent { color: #5eead4 !important; }
.muted { color: #64748b; }
.spacer { flex: 1; }

.err-banner { display: flex; align-items: center; justify-content: space-between; background: rgba(248, 113, 113, 0.12); border-bottom: 1px solid rgba(248, 113, 113, 0.3); color: #fca5a5; padding: 8px 16px; font-size: 12.5px; }
.close-btn { background: none; border: none; color: #fca5a5; cursor: pointer; font-size: 14px; }

.main-area { flex: 1; min-height: 0; display: flex; }
.panel { width: 330px; flex-shrink: 0; border-left: 1px solid #1f2430; background: #101219; padding: 16px; overflow-y: auto; }
.p-title { margin: 0 0 8px; font-size: 15px; font-weight: 600; color: #f1f5f9; }
.p-desc { margin: 0 0 14px; font-size: 12px; line-height: 1.65; color: #8b98ac; }
.stat-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 16px; }
.stat-card { background: #151924; border: 1px solid #232a3a; border-radius: 8px; padding: 10px; }
.sc-val { font-size: 18px; font-weight: 700; color: #5eead4; }
.sc-val small { font-size: 11px; font-weight: 400; color: #94a3b8; }
.sc-key { font-size: 11px; color: #8b98ac; margin-top: 3px; }
.sec-head { font-size: 12px; font-weight: 600; color: #cbd5e1; margin: 12px 0 8px; }
.branch-list { display: flex; flex-direction: column; gap: 2px; }
.branch-row { display: flex; align-items: center; gap: 7px; padding: 5px 7px; border-radius: 5px; cursor: pointer; font-size: 12px; }
.branch-row:hover { background: #1a202e; }
.br-dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
.br-name { color: #d7e0ee; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.br-head { font-size: 9px; color: #5eead4; border: 1px solid rgba(94, 234, 212, 0.35); border-radius: 3px; padding: 0 3px; }
.br-sha { margin-left: auto; color: #64748b; font-size: 11px; }

.sel-head { display: flex; align-items: center; gap: 8px; margin-bottom: 12px; }
.sha-badge { background: rgba(43, 184, 168, 0.15); color: #5eead4; padding: 3px 8px; border-radius: 5px; font-weight: 700; font-size: 13px; }
.mini-btn { background: #1b2130; border: 1px solid #2d3648; color: #cbd5e1; border-radius: 4px; padding: 3px 8px; font-size: 11px; cursor: pointer; }
.mini-btn:hover { border-color: #4b5b7a; }
.msg-box { font-size: 13px; line-height: 1.55; color: #eef2f7; background: #151924; border: 1px solid #232a3a; border-radius: 7px; padding: 10px; margin-bottom: 8px; word-break: break-word; white-space: pre-wrap; }
.meta-line { font-size: 11.5px; color: #8b98ac; margin-top: 4px; }
.parents-box { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-top: 10px; font-size: 11px; }
.muted-label { color: #64748b; }
.parent-link { color: #5eead4; cursor: pointer; background: rgba(43,184,168,.08); padding: 2px 6px; border-radius: 4px; }
.file-list { display: flex; flex-direction: column; gap: 4px; max-height: 320px; overflow-y: auto; }
.file-row { display: flex; align-items: center; gap: 7px; font-size: 11.5px; background: #141822; padding: 5px 7px; border-radius: 5px; }
.f-tag { font-size: 9px; font-weight: 700; padding: 1px 4px; border-radius: 3px; flex-shrink: 0; }
.ft-add { background: rgba(43,184,168,.16); color: #5eead4; }
.ft-modify { background: rgba(251,191,36,.15); color: #fbbf24; }
.ft-delete { background: rgba(248,113,113,.16); color: #f87171; }
.ft-rename, .ft-copy { background: rgba(107,143,214,.18); color: #93b4f5; }
.f-path { color: #cbd5e1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.muted-box { font-size: 12px; color: #64748b; line-height: 1.6; padding: 8px 10px; border-radius: 6px; background: rgba(255,255,255,.02); }
.tip-box { margin-top: 14px; font-size: 11.5px; color: #7dd3c8; background: rgba(43,184,168,.07); border: 1px solid rgba(43,184,168,.18); border-radius: 6px; padding: 8px 10px; line-height: 1.5; }
.pair-card { display: flex; align-items: center; gap: 10px; background: #151924; border: 1px solid #283244; border-radius: 8px; padding: 10px; margin-bottom: 8px; }
.pair-order { width: 22px; height: 22px; border-radius: 50%; background: #0f3d38; color: #5eead4; border: 1px solid #5eead4; display: flex; align-items: center; justify-content: center; font-weight: 700; font-size: 12px; }
.pair-sha { font-size: 12.5px; color: #e2e8f0; font-weight: 600; }
.pair-msg { font-size: 11px; color: #8b98ac; margin-top: 3px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
