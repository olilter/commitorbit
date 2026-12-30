<template>
  <div class="bp-panel" @keydown.esc.stop="emit('close')">
    <div class="bp-head">
      <div class="bp-tabs">
        <button class="bp-tab" :class="{ on: tab === 'branch' }" @click="tab = 'branch'">本地分支</button>
        <button class="bp-tab" :class="{ on: tab === 'tag' }" @click="tab = 'tag'">标签 / 游离检出</button>
      </div>
      <button class="bp-close" title="关闭面板" @click="emit('close')">✕</button>
    </div>

    <div v-if="!store.repoInfo?.headBranch" class="bp-detached-tip">
      当前为游离 HEAD（只看代码不影响已有分支，切回本地分支即可恢复）。
    </div>

    <!-- 本地分支页 -->
    <div v-if="tab === 'branch'" class="bp-body">
      <input v-model="branchFilter" class="bp-input" placeholder="筛选本地分支…" />

      <div class="bp-branch-list">
        <div
          v-for="b in filteredBranches"
          :key="b.fullName"
          class="bp-branch-row"
          :class="{ current: isCurrentBranch(b.name, b.isHead) }"
          :title="isCurrentBranch(b.name, b.isHead) ? '当前所在分支（无需切换）' : '点击切换到 ' + b.name"
          @click="doSwitch(b.name, false)"
        >
          <span class="bp-bname mono">{{ b.name }}</span>
          <span v-if="isCurrentBranch(b.name, b.isHead)" class="bp-head-tag">当前</span>
          <span v-else class="bp-switch-hint">{{ store.opsBusy ? '…' : '切换' }}</span>
          <span class="bp-bsha mono">{{ b.sha.slice(0, 7) }}</span>
        </div>
        <div v-if="!filteredBranches.length" class="bp-empty">没有匹配的本地分支</div>
      </div>

      <div class="bp-section">+ 新建分支</div>
      <label class="bp-label">分支名</label>
      <input
        v-model="branchName"
        class="bp-input mono"
        placeholder="例如 feat/login"
        @keyup.enter="doCreateBranch"
      />
      <label class="bp-label">起点（分支名或提交 SHA，默认当前 HEAD / 选中提交）</label>
      <input v-model="branchStart" class="bp-input mono" placeholder="默认 HEAD" />
      <label class="bp-check">
        <input v-model="checkoutAfterCreate" type="checkbox" :disabled="store.opsBusy" />
        创建后立即切换
      </label>
      <div class="bp-actions">
        <button class="bp-btn primary" :disabled="store.opsBusy || !branchName.trim()" @click="doCreateBranch">
          {{ store.opsBusy ? '执行中…' : '创建分支' }}
        </button>
      </div>
      <div class="bp-hint">若切换会覆盖工作区未提交修改，Git 会安全拒绝并列出受影响文件；本工具绝不使用 -f 强切。</div>
    </div>

    <!-- 标签 / 游离检出页 -->
    <div v-else class="bp-body">
      <div class="bp-section">+ 新建标签</div>
      <label class="bp-label">标签名</label>
      <input v-model="tagName" class="bp-input mono" placeholder="例如 v0.3.0" />
      <label class="bp-label">目标提交（SHA / 分支名，默认选中提交或 HEAD）</label>
      <input v-model="tagTarget" class="bp-input mono" placeholder="默认 HEAD" />
      <label class="bp-label">附注说明（可选；填写则创建附注标签 git tag -a）</label>
      <input v-model="tagMessage" class="bp-input" placeholder="留空则创建轻量标签" />
      <div class="bp-actions">
        <button class="bp-btn primary" :disabled="store.opsBusy || !tagName.trim()" @click="doCreateTag">
          {{ store.opsBusy ? '执行中…' : '创建标签' }}
        </button>
      </div>

      <div class="bp-section">按标签 / 提交游离检出</div>
      <label class="bp-label">标签名或提交 SHA</label>
      <input v-model="detachTarget" class="bp-input mono" placeholder="例如 v0.1.0 或提交 SHA" />
      <div class="bp-actions">
        <button class="bp-btn" :disabled="store.opsBusy || !detachTarget.trim()" @click="doDetach">
          以游离 HEAD 检出
        </button>
      </div>
      <div class="bp-hint">
        「游离 HEAD」就是把 HEAD 指针直接放到某个提交上，用来临时查看历史代码；不会改动任何分支。看完后在「本地分支」里点一下原分支就能切回来。
      </div>
    </div>

    <div v-if="store.opsError" class="bp-err">{{ store.opsError }}</div>
    <div v-else-if="store.opsNotice" class="bp-ok">{{ store.opsNotice }}</div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import type { RefInfo } from '../core/types'
import { useGraphStore } from '../stores/graph'

const props = defineProps<{
  preset?: { startPoint?: string; targetSha?: string } | null
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'switched', headSha: string | null): void
}>()

const store = useGraphStore()
const tab = ref<'branch' | 'tag'>('branch')
const branchFilter = ref('')
const branchName = ref('')
const branchStart = ref(props.preset?.startPoint ?? '')
const checkoutAfterCreate = ref(true)
const tagName = ref('')
const tagTarget = ref(props.preset?.targetSha ?? '')
const tagMessage = ref('')
const detachTarget = ref('')

const localBranches = computed<RefInfo[]>(() =>
  store.refs
    .filter(r => r.kind === 'branch')
    .slice()
    .sort((a, b) => {
      const ah = isCurrentBranch(a.name, a.isHead) ? 0 : 1
      const bh = isCurrentBranch(b.name, b.isHead) ? 0 : 1
      if (ah !== bh) return ah - bh
      return a.name.localeCompare(b.name)
    })
)

const filteredBranches = computed<RefInfo[]>(() => {
  const q = branchFilter.value.trim().toLowerCase()
  const list = localBranches.value
  return (q ? list.filter(b => b.name.toLowerCase().includes(q)) : list).slice(0, 200)
})

function isCurrentBranch(name: string, _isHead: boolean): boolean {
  return !!store.repoInfo && name === store.repoInfo.headBranch
}

async function doSwitch(name: string, detach: boolean) {
  if (store.opsBusy) return
  // 当前所在分支不重复执行 git switch，避免生成无意义的 Undo 记录
  if (!detach && store.repoInfo?.headBranch === name) return
  const info = await store.runSwitchBranch(name, detach)
  if (info && !detach) {
    // 切换成功后保留面板可见新 HEAD，并把视图定位到新 HEAD 提交
    emit('switched', info.headSha)
  }
}

async function doCreateBranch() {
  if (!branchName.value.trim() || store.opsBusy) return
  const info = await store.runCreateBranch(branchName.value, branchStart.value || null, checkoutAfterCreate.value)
  if (info) {
    branchName.value = ''
    if (checkoutAfterCreate.value) emit('switched', info.headSha)
  }
}

async function doCreateTag() {
  if (!tagName.value.trim() || store.opsBusy) return
  const info = await store.runCreateTag(tagName.value, tagTarget.value || 'HEAD', tagMessage.value || undefined)
  if (info) {
    tagName.value = ''
    tagMessage.value = ''
  }
}

async function doDetach() {
  if (!detachTarget.value.trim() || store.opsBusy) return
  await doSwitch(detachTarget.value.trim(), true)
}

onMounted(() => {
  // 起点输入框留空时后端默认 HEAD；标签目标预填当前选中真实提交
  if (!tagTarget.value && store.selectedCommit?.sha) {
    tagTarget.value = store.selectedCommit.sha
  }
})

watch(
  () => props.preset,
  p => {
    if (p?.startPoint !== undefined) branchStart.value = p.startPoint
    if (p?.targetSha !== undefined) tagTarget.value = p.targetSha
  }
)
</script>

<style scoped>
.bp-panel {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  width: 370px;
  max-width: calc(100vw - 32px);
  background: #14171f;
  border: 1px solid #2d3648;
  border-radius: 10px;
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.55);
  z-index: 80;
  padding: 12px;
  color: #dbe3ee;
}
.bp-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 10px; }
.bp-tabs { display: flex; gap: 4px; }
.bp-tab { background: none; border: none; border-bottom: 2px solid transparent; color: #94a3b8; font-size: 12.5px; font-weight: 600; padding: 4px 8px 6px; cursor: pointer; }
.bp-tab.on { color: #5eead4; border-bottom-color: #2bb8a8; }
.bp-close { background: none; border: none; color: #94a3b8; cursor: pointer; font-size: 13px; padding: 2px 4px; }
.bp-close:hover { color: #f1f5f9; }
.bp-detached-tip { font-size: 11px; color: #fbbf24; background: rgba(251, 191, 36, 0.08); border: 1px solid rgba(251, 191, 36, 0.28); border-radius: 6px; padding: 6px 8px; margin-bottom: 8px; line-height: 1.5; }
.bp-body { display: flex; flex-direction: column; }
.bp-input { background: #0c0e14; border: 1px solid #2a3140; color: #e2e8f0; border-radius: 5px; padding: 6px 8px; font-size: 12px; outline: none; margin-bottom: 6px; width: 100%; }
.bp-input:focus { border-color: #2bb8a8; }
.bp-branch-list { max-height: 200px; overflow-y: auto; display: flex; flex-direction: column; gap: 2px; border: 1px solid #222836; border-radius: 6px; padding: 4px; background: #0f1219; margin-bottom: 4px; }
.bp-branch-row { display: flex; align-items: center; gap: 8px; padding: 5px 7px; border-radius: 4px; cursor: pointer; font-size: 12px; }
.bp-branch-row:hover { background: #1b2230; }
.bp-branch-row.current { background: rgba(43, 184, 168, 0.09); cursor: default; }
.bp-bname { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #e2e8f0; }
.bp-head-tag { font-size: 10px; color: #5eead4; border: 1px solid rgba(94, 234, 212, 0.4); border-radius: 3px; padding: 0 4px; }
.bp-switch-hint { font-size: 10.5px; color: #5eead4; opacity: 0.85; }
.bp-bsha { font-size: 10.5px; color: #64748b; }
.bp-empty { font-size: 11.5px; color: #64748b; padding: 10px; text-align: center; }
.bp-section { font-size: 12px; font-weight: 600; color: #cbd5e1; margin: 10px 0 6px; }
.bp-label { font-size: 11px; color: #8b98ac; margin: 2px 0 4px; }
.bp-check { display: flex; align-items: center; gap: 6px; font-size: 12px; color: #cbd5e1; margin: 4px 0 2px; cursor: pointer; }
.bp-actions { display: flex; gap: 8px; margin-top: 8px; }
.bp-btn { background: #1b2130; border: 1px solid #2d3648; color: #cbd5e1; border-radius: 5px; padding: 6px 12px; font-size: 12px; cursor: pointer; }
.bp-btn:hover:not(:disabled) { border-color: #4b5b7a; background: #232b3d; }
.bp-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.bp-btn.primary { border-color: rgba(43, 184, 168, 0.5); color: #5eead4; background: rgba(43, 184, 168, 0.12); font-weight: 600; }
.bp-hint { font-size: 11px; color: #64748b; line-height: 1.55; margin-top: 8px; }
.bp-err { margin-top: 10px; font-size: 11.5px; color: #fca5a5; background: rgba(248, 113, 113, 0.1); border: 1px solid rgba(248, 113, 113, 0.3); border-radius: 6px; padding: 8px; white-space: pre-wrap; word-break: break-word; line-height: 1.55; max-height: 160px; overflow-y: auto; }
.bp-ok { margin-top: 10px; font-size: 11.5px; color: #5eead4; background: rgba(43, 184, 168, 0.09); border: 1px solid rgba(43, 184, 168, 0.25); border-radius: 6px; padding: 7px 8px; line-height: 1.5; }
</style>
