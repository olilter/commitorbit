<template>
  <svg
    class="co-icon"
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    :stroke-width="strokeWidth"
    stroke-linecap="round"
    stroke-linejoin="round"
    :role="label ? 'img' : undefined"
    :aria-label="label || undefined"
    :aria-hidden="label ? undefined : 'true'"
    focusable="false"
  >
    <title v-if="label">{{ label }}</title>
    <component :is="s.tag" v-for="(s, i) in shapes" :key="i" v-bind="s.attrs" />
  </svg>
</template>

<script setup lang="ts">
import { computed } from 'vue'

/**
 * 全应用统一图标组件。
 * - 统一画布：24×24 viewBox、线性描边、圆头圆角、颜色继承 currentColor；
 * - 统一线宽：默认 1.7（16px 渲染约 1.1px），需要更轻的辅助图标可传 1.5；
 * - 只做装饰时保持 aria-hidden，语义图标传 label。
 * 不要再用 ✕ ▾ ▸ ⇄ ↩ ● 这类字符字形当图标：它们的线宽、基线与字体回退都不可控。
 */
type Shape = { tag: 'path' | 'circle' | 'line' | 'rect'; attrs: Record<string, string | number> }

type IconName =
  | 'close' | 'chevron-down' | 'chevron-right' | 'plus' | 'folder' | 'refresh'
  | 'pause' | 'play' | 'branch' | 'undo' | 'swap' | 'locate' | 'tag' | 'search'
  | 'panel' | 'reset' | 'arrow-right' | 'alert' | 'check' | 'info' | 'merge'
  | 'commit' | 'history' | 'file' | 'filter' | 'orbit' | 'rows'

const p = (d: string): Shape => ({ tag: 'path', attrs: { d } })
const c = (cx: number, cy: number, r: number): Shape => ({ tag: 'circle', attrs: { cx, cy, r } })
const l = (x1: number, y1: number, x2: number, y2: number): Shape => ({ tag: 'line', attrs: { x1, y1, x2, y2 } })

const ICONS: Record<IconName, Shape[]> = {
  close: [p('M6 6l12 12M18 6L6 18')],
  'chevron-down': [p('M6 9l6 6 6-6')],
  'chevron-right': [p('M9 6l6 6-6 6')],
  plus: [p('M12 5v14M5 12h14')],
  folder: [p('M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2.5h7.5A2.5 2.5 0 0 1 21 10v8.5A2.5 2.5 0 0 1 18.5 21h-13A2.5 2.5 0 0 1 3 18.5z')],
  refresh: [
    p('M3 12a9 9 0 0 1 15-6.7L21 8'),
    p('M21 3v5h-5'),
    p('M21 12a9 9 0 0 1-15 6.7L3 16'),
    p('M3 21v-5h5')
  ],
  pause: [l(9, 5, 9, 19), l(15, 5, 15, 19)],
  play: [p('M8 5.5v13l11-6.5z')],
  branch: [l(6, 4, 6, 15), c(18, 6, 3), c(6, 18, 3), p('M18 9a9 9 0 0 1-9 9')],
  undo: [p('M9 14 4 9l5-5'), p('M4 9h10.5a5.5 5.5 0 0 1 0 11H11')],
  swap: [p('M4 8h16M16 4l4 4-4 4'), p('M20 16H4M8 12l-4 4 4 4')],
  locate: [c(12, 12, 3), c(12, 12, 7.5), l(12, 2, 12, 5), l(12, 19, 12, 22), l(2, 12, 5, 12), l(19, 12, 22, 12)],
  tag: [p('M3 12.5V4a1 1 0 0 1 1-1h8.5L21 11.5 12.5 20z'), c(7.5, 7.5, 1.5)],
  search: [c(11, 11, 6.5), l(16, 16, 21, 21)],
  panel: [{ tag: 'rect', attrs: { x: 3, y: 4, width: 18, height: 16, rx: 2 } }, l(15, 4, 15, 20)],
  reset: [p('M3 12a9 9 0 1 0 3-6.7'), p('M3 4v5h5')],
  'arrow-right': [p('M5 12h14M13 6l6 6-6 6')],
  alert: [p('M12 4 2.5 20h19z'), l(12, 10, 12, 14), p('M12 17.5h.01')],
  check: [c(12, 12, 9), p('M8.5 12.5l2.5 2.5 4.5-5')],
  info: [c(12, 12, 9), p('M12 11v5'), p('M12 8h.01')],
  merge: [c(18, 18, 3), c(6, 6, 3), p('M6 21V9a9 9 0 0 0 9 9')],
  commit: [c(12, 12, 3), l(3, 12, 9, 12), l(15, 12, 21, 12)],
  history: [c(12, 12, 9), p('M12 7v5l3 2')],
  file: [p('M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z'), p('M14 3v5h5')],
  filter: [p('M4 5h16l-6 7v6l-4 2v-8z')],
  orbit: [p('M4 12c0-3.3 3.6-6 8-6s8 2.7 8 6-3.6 6-8 6-8-2.7-8-6z'), c(12, 12, 2)],
  rows: [p('M4 6h16M4 12h16M4 18h16')]
}

const props = withDefaults(
  defineProps<{ name: IconName; size?: number | string; strokeWidth?: number; label?: string }>(),
  { size: 16, strokeWidth: 1.7, label: '' }
)

const shapes = computed(() => ICONS[props.name] ?? [])
</script>
