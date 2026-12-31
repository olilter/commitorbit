<template>
  <div class="cw-wrap">
    <div class="cw-head">
      <div class="cw-head-text">
        <div class="cw-title">提交工作台</div>
        <div class="cw-sub mono">
          当前分支 {{ store.repoInfo?.headBranch || '游离 HEAD' }} · 已暂存 {{ store.stagedCount }} · 共 {{ totalCount }} 项
          <span v-if="store.worktreeChanges?.headUnborn" class="cw-unborn">（空仓库首次提交）</span>
        </div>
      </div>
      <div class="cw-spacer"></div>
      <button
        class="cw-mini"
        :disabled="store.worktreeChangesLoading || busy"
        title="重新读取工作区文件状态（外部 git add / commit 后可手动同步）"
        @click="store.loadWorktreeChanges()"
      >
        {{ store.worktreeChangesLoading ? '刷新中…' : '刷新列表' }}
      </button>
    </div>

    <!-- 内联错误条 / 成功提示 -->
    <div v-if="store.commitError" class="cw-error">
      <span class="cw-error-text">{{ store.commitError }}</span>
      <button class="cw-close" title="关闭提示" @click="store.commitError = ''">✕</button>
    </div>
    <div v-if="store.commitNotice" class="cw-notice">{{ store.commitNotice }}</div>
    <div v-if="store.worktreeChangesError" class="cw-error">
      <span class="cw-error-text">读取工作区文件状态失败：{{ store.worktreeChangesError }}</span>
    </div>
    <div v-if="store.worktreeChanges?.truncated" class="cw-warn">
      文件状态列表输出超过 4MiB 已截断，以下仅显示已解析的部分（已暂存 {{ store.stagedCount }} 项）；「全部暂存 / 全部取消暂存」仍作用于完整工作区，不受列表截断影响。
    </div>

    <!-- 文件列表 -->
    <div class="cw-sec-head">
      <span>工作区文件（勾选即暂存 / 取消暂存）</span>
      <span class="cw-hint">单文件立即生效，后端返回后以真实状态回填</span>
    </div>
    <div v-if="!store.worktreeChanges && store.worktreeChangesLoading" class="cw-empty">正在读取工作区文件状态…</div>
    <div v-else-if="!store.worktreeChanges" class="cw-empty">尚未加载文件列表；点击右上角「刷新列表」重试。</div>
    <div v-else-if="totalCount === 0" class="cw-empty">工作区没有未提交的改动（或所有改动已提交）。</div>
    <div v-else class="cw-file-list">
      <div
        v-for="e in visibleEntries"
        :key="e.path"
        class="cw-row"
        :class="{ staged: isStaged(e), busy }"
      >
        <input
          class="cw-check"
          type="checkbox"
          :checked="isStaged(e)"
          :disabled="busy"
          :title="isStaged(e) ? '取消暂存该文件（保留工作区内容）' : '暂存该文件'"
          :aria-label="'暂存 ' + e.path"
          @change="onToggle(e, $event)"
        />
        <span class="cw-badge" :class="'cw-tone-' + tone(e)">{{ statusText(e) }}</span>
        <span class="cw-path mono" :title="e.oldPath ? e.oldPath + ' → ' + e.path : e.path">
          <template v-if="e.oldPath && e.oldPath !== e.path">{{ e.oldPath }} → </template>{{ e.path }}
        </span>
        <span v-if="statOf(e)" class="cw-stats mono">
          <b class="cw-add">+{{ statOf(e)!.additions }}</b>
          <b class="cw-del">−{{ statOf(e)!.deletions }}</b>
        </span>
      </div>
      <div v-if="hiddenCount > 0" class="cw-more">
        还有 {{ hiddenCount }} 项未显示（列表最多展示前 {{ maxRows }} 行，可分批勾选，或用「全部暂存 / 全部取消暂存」一次处理）。
      </div>
    </div>

    <!-- 底部按钮区 -->
    <div class="cw-actions">
      <button
        class="cw-btn"
        :disabled="busy || totalCount === 0"
        title="将工作区内全部改动（遵守 .gitignore）加入暂存区"
        @click="store.stageAll()"
      >
        全部暂存
      </button>
      <button
        class="cw-btn"
        :disabled="busy || store.stagedCount === 0"
        title="把暂存区全部内容撤出（工作区文件内容不变）"
        @click="store.unstageAll()"
      >
        全部取消暂存
      </button>
      <div class="cw-spacer"></div>
      <button
        class="cw-btn cw-commit-btn"
        :disabled="commitDisabled"
        :title="commitDisabledReason"
        @click="store.submitCommit()"
      >
        {{ store.commitBusy ? '提交中…' : '提交' }}（Ctrl+Enter）
      </button>
    </div>

    <!-- 提交信息 -->
    <div class="cw-sec-head">
      <span>提交信息</span>
      <span class="cw-hint">输入关键字后可从最近 {{ store.recentSubjects.length }} 条提交标题联想</span>
    </div>
    <div class="cw-subject-row">
      <input
        class="cw-subject mono"
        list="cw-subject-list"
        :value="subjectValue"
        :disabled="store.commitBusy"
        placeholder="标题行联想：选择最近提交的标题填入提交信息首行"
        aria-label="提交标题联想"
        @change="onPickSubject"
      />
      <datalist id="cw-subject-list">
        <option v-for="s in store.recentSubjects" :key="s" :value="s"></option>
      </datalist>
    </div>
    <textarea
      v-model="store.commitMessage"
      class="cw-msg mono"
      rows="4"
      :disabled="store.commitBusy"
      placeholder="填写提交信息（第一行为标题，空一行后可写正文；Ctrl+Enter 提交，仅提交已暂存文件）"
      aria-label="提交信息"
      @keydown.ctrl.enter.prevent="onCtrlEnter"
    ></textarea>
    <div class="cw-msg-foot muted-hint">
      只会提交「已暂存」内容；不会跳过仓库的 pre-commit / commit-msg hooks，也不会执行 amend 或强推。
    </div>

    <!-- 本次提交预览 -->
    <div class="cw-sec-head">
      <span>本次提交预览（已暂存 {{ store.stagedCount }} 个文件）</span>
      <span class="cw-hint">等价 git diff --cached</span>
    </div>
    <div v-if="store.stagedCount === 0 && !store.commitPreviewLoading" class="cw-empty">
      暂存区为空：勾选上方文件后，这里会实时显示本次提交将包含的行级差异。
    </div>
    <DiffViewer v-else :diff="store.commitPreview" :loading="store.commitPreviewLoading" :error="store.commitPreviewError" />
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import DiffViewer from './DiffViewer.vue'
import {
  COMMIT_MAX_ROWS,
  changeStatusText,
  changeStatusTone,
  isStagedChange,
  splitVisibleEntries
} from '../core/commit'
import type { WorktreeChange } from '../core/types'
import { useGraphStore } from '../stores/graph'

const store = useGraphStore()
const maxRows = COMMIT_MAX_ROWS

const entries = computed<WorktreeChange[]>(() => store.worktreeChanges?.entries ?? [])
const totalCount = computed(() => entries.value.length)
const split = computed(() => splitVisibleEntries(entries.value))
const visibleEntries = computed(() => split.value.visible)
const hiddenCount = computed(() => split.value.hiddenCount)

const busy = computed(() => store.opsBusy || store.commitBusy)
const canCommit = computed(
  () => store.mode === 'local' && !busy.value && store.commitMessage.trim().length > 0 && store.stagedCount > 0
)
const commitDisabled = computed(() => !canCommit.value)
const commitDisabledReason = computed(() => {
  if (store.mode !== 'local') return '仅本地真实仓库可提交（压测模式不提供提交入口）'
  if (store.commitBusy) return '正在提交，请稍候…'
  if (store.opsBusy) return '正在执行其他写操作，请稍候…'
  if (!store.commitMessage.trim()) return '请先填写提交信息'
  if (store.stagedCount === 0) return '没有已暂存的改动：请先勾选要提交的文件'
  return '提交已暂存内容（Ctrl+Enter）'
})

const statMap = computed(() => {
  const m = new Map<string, { additions: number; deletions: number }>()
  for (const f of store.commitPreview?.files ?? []) {
    m.set(f.path, { additions: f.additions, deletions: f.deletions })
  }
  return m
})

function isStaged(e: WorktreeChange): boolean {
  return isStagedChange(e)
}

function statusText(e: WorktreeChange): string {
  return changeStatusText(e)
}

function tone(e: WorktreeChange): string {
  return changeStatusTone(e)
}

function statOf(e: WorktreeChange): { additions: number; deletions: number } | null {
  return statMap.value.get(e.path) || null
}

const subjectValue = computed(() => store.commitMessage.split('\n')[0] || '')

function onPickSubject(ev: Event) {
  const v = (ev.target as HTMLInputElement).value
  const lines = store.commitMessage.split('\n')
  if (lines.length > 1) {
    lines[0] = v
    store.commitMessage = lines.join('\n')
  } else {
    store.commitMessage = v
  }
}

function onCtrlEnter() {
  if (!canCommit.value) return
  void store.submitCommit()
}

/**
 * 复选框变更（R9-2）：浏览器点击时已先原生翻转 el.checked，而 Vue 只在动态 prop 值变化时才 patch
 * （失败时 isStaged(e) 不变 → checked prop 不会被回写）。因此在 toggleStage 结束后按 store 当前
 * 真实状态显式回写勾选态：后端失败时勾选框回到原状，成功后与后端返回的新列表保持一致。
 */
async function onToggle(e: WorktreeChange, ev: Event) {
  const el = ev.target as HTMLInputElement
  await store.toggleStage(e.path)
  const cur = store.worktreeChanges?.entries.find(x => x.path === e.path)
  el.checked = cur ? isStaged(cur) : false
}
</script>

<style scoped>
.cw-wrap { display: flex; flex-direction: column; gap: 8px; margin-bottom: 14px; }
.cw-head { display: flex; align-items: flex-start; gap: 8px; }
.cw-head-text { min-width: 0; }
.cw-title { font-size: 14px; font-weight: 700; color: #f1f5f9; }
.cw-sub { font-size: 11px; color: #8b98ac; margin-top: 3px; }
.cw-unborn { color: #fbbf24; }
.cw-spacer { flex: 1; }
.cw-mini {
  background: #1b2130; border: 1px solid #2d3648; color: #cbd5e1; border-radius: 4px;
  padding: 3px 8px; font-size: 11px; cursor: pointer; white-space: nowrap;
}
.cw-mini:hover:not(:disabled) { border-color: #4b5b7a; }
.cw-mini:disabled { opacity: 0.5; cursor: not-allowed; }

.cw-error {
  display: flex; align-items: flex-start; justify-content: space-between; gap: 8px;
  background: rgba(248, 113, 113, 0.12); border: 1px solid rgba(248, 113, 113, 0.35);
  border-radius: 6px; padding: 8px 10px; color: #fca5a5; font-size: 11.5px; line-height: 1.55;
}
.cw-error-text { white-space: pre-wrap; word-break: break-word; }
.cw-close { background: none; border: none; color: #fca5a5; cursor: pointer; font-size: 12px; line-height: 1.2; }
.cw-notice {
  background: rgba(52, 211, 153, 0.1); border: 1px solid rgba(52, 211, 153, 0.3);
  border-radius: 6px; padding: 7px 10px; color: #6ee7b7; font-size: 11.5px; line-height: 1.55; word-break: break-word;
}
.cw-warn {
  background: rgba(251, 191, 36, 0.09); border: 1px solid rgba(251, 191, 36, 0.3);
  border-radius: 6px; padding: 7px 10px; color: #fbbf24; font-size: 11px; line-height: 1.55;
}

.cw-sec-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; font-size: 12px; font-weight: 600; color: #cbd5e1; margin-top: 4px; }
.cw-hint { font-size: 10.5px; font-weight: 400; color: #64748b; }
.cw-empty { font-size: 11.5px; color: #64748b; line-height: 1.6; padding: 8px 10px; border-radius: 6px; background: rgba(255, 255, 255, 0.02); }

.cw-file-list { display: flex; flex-direction: column; gap: 2px; max-height: 260px; overflow-y: auto; background: #0d1016; border: 1px solid #1e2532; border-radius: 7px; padding: 5px; }
.cw-row { display: flex; align-items: center; gap: 7px; padding: 4px 6px; border-radius: 4px; font-size: 11.5px; }
.cw-row:hover { background: #151b27; }
.cw-row.staged { background: rgba(43, 184, 168, 0.06); }
.cw-row.busy { opacity: 0.7; }
.cw-check { margin: 0; accent-color: #2bb8a8; cursor: pointer; flex-shrink: 0; }
.cw-check:disabled { cursor: not-allowed; }
.cw-badge { font-size: 10px; padding: 1px 5px; border-radius: 3px; flex-shrink: 0; white-space: nowrap; }
.cw-tone-staged { background: rgba(52, 211, 153, 0.14); color: #34d399; }
.cw-tone-partial { background: rgba(251, 191, 36, 0.14); color: #fbbf24; }
.cw-tone-unstaged { background: rgba(107, 143, 214, 0.14); color: #93b4f5; }
.cw-tone-untracked { background: rgba(148, 163, 184, 0.14); color: #cbd5e1; }
.cw-path { color: #e2e8f0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; flex: 1; }
.cw-stats { font-size: 10.5px; flex-shrink: 0; display: inline-flex; gap: 4px; }
.cw-add { color: #34d399; font-weight: 600; }
.cw-del { color: #f87171; font-weight: 600; }
.cw-more { font-size: 10.5px; color: #fbbf24; padding: 5px 6px 2px; line-height: 1.5; }

.cw-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.cw-btn {
  background: #1b2130; border: 1px solid #2d3648; color: #cbd5e1; border-radius: 5px;
  padding: 5px 10px; font-size: 11.5px; cursor: pointer; white-space: nowrap;
}
.cw-btn:hover:not(:disabled) { border-color: #4b5b7a; background: #232b3d; }
.cw-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.cw-commit-btn { border-color: rgba(43, 184, 168, 0.55); color: #5eead4; background: rgba(43, 184, 168, 0.14); font-weight: 700; }
.cw-commit-btn:hover:not(:disabled) { background: rgba(43, 184, 168, 0.22); }

.cw-subject-row { display: flex; }
.cw-subject {
  flex: 1; background: #0c0e14; border: 1px solid #2a3140; color: #dbe3ee; border-radius: 5px;
  padding: 5px 8px; font-size: 11.5px; outline: none;
}
.cw-subject:focus { border-color: #2bb8a8; }
.cw-msg {
  width: 100%; box-sizing: border-box; resize: vertical; min-height: 76px;
  background: #0c0e14; border: 1px solid #2a3140; color: #e2e8f0; border-radius: 6px;
  padding: 8px; font-size: 12px; line-height: 1.55; outline: none;
}
.cw-msg:focus { border-color: #2bb8a8; }
.cw-msg:disabled { opacity: 0.6; }
.cw-msg-foot { margin-top: -2px; font-size: 11px; color: #64748b; line-height: 1.55; }
</style>
