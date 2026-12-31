import { PALETTE, edgeGeometry, type LayoutNode, type LayoutState } from '../core/layout'
import {
  anchorCameraOnResize,
  orbitDefaultCamera,
  visibleCandidateRange,
  worldToScreen,
  type Camera,
  type ViewRect
} from '../core/viewport'
import type { RelationLink } from '../core/types'

export interface RendererCallbacks {
  onNodeClick?: (sha: string, additive: boolean) => void
  onHoverChange?: (sha: string | null) => void
  onBadgeClick?: (link: RelationLink) => void
  onCameraChange?: (cam: Camera) => void
  onStats?: (stats: RenderStats) => void
  onOffsetsChange?: () => void
}

export interface RenderStats {
  fps: number
  drawMs: number
  visibleNodes: number
  visibleEdges: number
  labelCount: number
  scale: number
  /** 最近 500ms 内无重绘（画面静止）：HUD 显示「空闲」而非把空转 rAF 间隔当 FPS */
  idle: boolean
}

interface LabelSlot {
  el: HTMLDivElement
  refsEl: HTMLDivElement
  msgEl: HTMLDivElement
  metaEl: HTMLDivElement
  sha: string
  lastTf: string
  compact: boolean
}

const MAX_LABEL_SLOTS = 260
const REL_COLORS: Record<RelationLink['status'], string> = {
  open: '#2bb8a8',
  reviewing: '#fbbf24',
  conflict: '#f87171',
  clean: '#34d399'
}

interface BadgeHitBox {
  x: number
  y: number
  w: number
  h: number
  link: RelationLink
}

/**
 * 三层渲染器（与 Vue 响应式解耦）：
 * 1. 底层 baseCanvas：固定视口尺寸，批量按颜色 stroke/fill 画边与圆点
 * 2. 顶层 topCanvas：hover 邻接高亮、选中双环、PR/冲突关系弧
 * 3. HTML 标签池：sha 稳定槽位复用，平移缩放仅更新 transform: translate3d
 */
export class GraphRenderer {
  private stage: HTMLDivElement
  private baseCanvas: HTMLCanvasElement
  private topCanvas: HTMLCanvasElement
  private labelLayer: HTMLDivElement
  private tooltipEl: HTMLDivElement
  private badgeRects: BadgeHitBox[] = []
  private hoverLink: RelationLink | null = null
  private tipLink: RelationLink | null = null
  private bctx: CanvasRenderingContext2D
  private tctx: CanvasRenderingContext2D
  private labelPool: LabelSlot[] = []
  private freeSlots: number[] = []
  private activeSlots = new Map<string, number>()

  private layout: LayoutState | null = null
  private links: RelationLink[] = []
  private offsets = new Map<string, { dx: number; dy: number }>()
  private selected: string[] = []
  private hoverSha: string | null = null
  // M3-C / M4-A 高亮集合（非响应式，只按可见候选节点 O(visible) 命中检查）
  private hlMode: 'conflict' | 'divergence' = 'conflict'
  private hlSource: Set<string> = new Set()
  private hlTarget: Set<string> = new Set()
  private hlBaseSha: string | null = null
  private topVisBuf: number[] = []

  private cam: Camera = { x: 0, y: 0, scale: 1 }
  private view: ViewRect = { width: 1, height: 1 }
  private hasMeasuredView = false
  private dpr = Math.min(window.devicePixelRatio || 1, 2)

  private rafId = 0
  private dirtyBase = true
  private dirtyTop = true
  private running = true
  private ro: ResizeObserver | null = null

  private cb: RendererCallbacks
  private drag: {
    mode: '' | 'pan' | 'node'
    pointerId: number
    moved: boolean
    startX: number
    startY: number
    camX: number
    camY: number
    nodeSha: string
    baseDx: number
    baseDy: number
    nodeOrigX: number
    nodeOrigY: number
  } = {
    mode: '', pointerId: -1, moved: false, startX: 0, startY: 0,
    camX: 0, camY: 0, nodeSha: '', baseDx: 0, baseDy: 0, nodeOrigX: 0, nodeOrigY: 0
  }

  private lastFrameTs = 0
  private activeFpsAcc = 0
  private activeFpsFrames = 0
  private fps = 60
  private lastStatsTs = 0
  private lastDrawTs = 0
  private lastDrawMs = 0
  private lastVisCount = 0
  private lastEdgeCount = 0
  private lastLabelCount = 0

  constructor(stage: HTMLDivElement, cb: RendererCallbacks) {
    this.stage = stage
    this.cb = cb
    this.baseCanvas = document.createElement('canvas')
    this.topCanvas = document.createElement('canvas')
    this.labelLayer = document.createElement('div')

    for (const c of [this.baseCanvas, this.topCanvas]) {
      c.style.position = 'absolute'
      c.style.left = '0'
      c.style.top = '0'
      c.style.width = '100%'
      c.style.height = '100%'
    }
    this.topCanvas.style.pointerEvents = 'none'
    this.tooltipEl = document.createElement('div')
    this.tooltipEl.className = 'orb-link-tip'
    this.tooltipEl.style.display = 'none'
    this.labelLayer.style.position = 'absolute'
    this.labelLayer.style.inset = '0'
    this.labelLayer.style.pointerEvents = 'none'
    this.labelLayer.style.overflow = 'hidden'

    this.stage.appendChild(this.baseCanvas)
    this.stage.appendChild(this.labelLayer)
    this.stage.appendChild(this.topCanvas)
    this.stage.appendChild(this.tooltipEl)
    this.bctx = this.baseCanvas.getContext('2d', { alpha: false })!
    this.tctx = this.topCanvas.getContext('2d')!

    for (let i = MAX_LABEL_SLOTS - 1; i >= 0; i--) {
      const el = document.createElement('div')
      el.className = 'orb-label'
      el.style.display = 'none'
      const refsEl = document.createElement('div')
      refsEl.className = 'orb-label-refs'
      const msgEl = document.createElement('div')
      msgEl.className = 'orb-label-msg'
      const metaEl = document.createElement('div')
      metaEl.className = 'orb-label-meta'
      el.append(refsEl, msgEl, metaEl)
      this.labelLayer.appendChild(el)
      this.labelPool.push({ el, refsEl, msgEl, metaEl, sha: '', lastTf: '', compact: false })
      this.freeSlots.push(i)
    }

    this.stage.addEventListener('pointerdown', this.onPointerDown)
    this.stage.addEventListener('pointermove', this.onPointerMove)
    this.stage.addEventListener('pointerup', this.onPointerUp)
    this.stage.addEventListener('pointercancel', this.onPointerUp)
    this.stage.addEventListener('pointerleave', this.onPointerLeave)
    this.stage.addEventListener('wheel', this.onWheel, { passive: false })
    this.stage.addEventListener('dblclick', this.onDblClick)

    this.ro = new ResizeObserver(() => this.resize())
    this.ro.observe(this.stage)
    this.resize()
    this.loop(0)
  }

  destroy() {
    this.running = false
    cancelAnimationFrame(this.rafId)
    this.ro?.disconnect()
    this.stage.removeEventListener('pointerdown', this.onPointerDown)
    this.stage.removeEventListener('pointermove', this.onPointerMove)
    this.stage.removeEventListener('pointerup', this.onPointerUp)
    this.stage.removeEventListener('pointercancel', this.onPointerUp)
    this.stage.removeEventListener('pointerleave', this.onPointerLeave)
    this.stage.removeEventListener('wheel', this.onWheel)
    this.stage.removeEventListener('dblclick', this.onDblClick)
    this.tooltipEl.remove()
  }

  private resize() {
    const rect = this.stage.getBoundingClientRect()
    const nextView: ViewRect = { width: Math.max(1, rect.width), height: Math.max(1, rect.height) }
    const changed = nextView.width !== this.view.width || nextView.height !== this.view.height
    if (this.hasMeasuredView && changed && this.layout && this.layout.count > 0) {
      // 以画布左上角为锚：窗口最大化/还原/拖动改变视口尺寸时保持图上每个点的屏幕位置不漂移
      const anchored = anchorCameraOnResize(this.cam, this.view, nextView)
      this.cam.x = anchored.x
      this.cam.y = anchored.y
      this.cb.onCameraChange?.(this.cam)
    }
    this.view = nextView
    this.hasMeasuredView = true
    this.dpr = Math.min(window.devicePixelRatio || 1, 2)
    for (const c of [this.baseCanvas, this.topCanvas]) {
      c.width = Math.round(this.view.width * this.dpr)
      c.height = Math.round(this.view.height * this.dpr)
    }
    this.requestDraw(true, true)
  }

  setLayout(layout: LayoutState, links: RelationLink[], keepCamera = false) {
    this.layout = layout
    this.links = links
    // 清理指向已消失节点的 offsets 与槽位
    for (const key of Array.from(this.activeSlots.keys())) {
      if (layout.bySha.get(key) === undefined) this.releaseSlot(key)
    }
    if (!keepCamera) this.resetView()
    else this.requestDraw(true, true)
  }

  setSelection(shas: string[]) {
    this.selected = shas
    this.requestDraw(false, true)
  }

  setHighlightSets(sourceSet: Set<string> | null, targetSet: Set<string> | null) {
    this.hlMode = 'conflict'
    this.hlBaseSha = null
    this.hlSource = sourceSet ?? new Set()
    this.hlTarget = targetSet ?? new Set()
    this.requestDraw(true, true)
  }

  /** M4-A 分叉归因高亮：A 侧孔雀青、B 侧琥珀、共同祖先亮白双环 */
  setDivergenceHighlight(aSet: Set<string> | null, bSet: Set<string> | null, mergeBaseSha: string | null) {
    this.hlMode = 'divergence'
    this.hlSource = aSet ?? new Set()
    this.hlTarget = bSet ?? new Set()
    this.hlBaseSha = mergeBaseSha
    this.requestDraw(true, true)
  }

  private hasConflictHighlight(): boolean {
    return this.hlSource.size > 0 || this.hlTarget.size > 0 || this.hlBaseSha !== null
  }

  private isHlMatch(sha: string): boolean {
    return this.hlSource.has(sha) || this.hlTarget.has(sha) || (this.hlBaseSha !== null && sha === this.hlBaseSha)
  }

  setHover(sha: string | null) {
    if (this.hoverSha === sha) return
    this.hoverSha = sha
    this.requestDraw(false, true)
  }

  /** 与 store 共享同一个拖拽偏移 Map，重建布局后用户拖拽不丢失 */
  setOffsets(offsets: Map<string, { dx: number; dy: number }>) {
    this.offsets = offsets
  }

  /** 前插新节点后补偿相机平移，使旧节点在屏幕上的像素位置完全不变 */
  compensateShift(dxWorld: number, dyWorld: number) {
    if (dxWorld === 0 && dyWorld === 0) return
    this.cam.x += dxWorld
    this.cam.y += dyWorld
    this.hideBadgeTooltip()
    this.cb.onCameraChange?.(this.cam)
    this.requestDraw(true, true)
  }

  focusPair(shaA: string, shaB: string) {
    if (!this.layout) return
    const ia = this.layout.bySha.get(shaA)
    const ib = this.layout.bySha.get(shaB)
    const na = ia !== undefined ? this.layout.nodes[ia] : undefined
    const nb = ib !== undefined ? this.layout.nodes[ib] : undefined
    if (na && nb) {
      this.cam.x = (na.x + nb.x) / 2
      this.cam.y = (na.y + nb.y) / 2 - 30
      this.cam.scale = Math.max(this.cam.scale, 0.8)
      this.cb.onCameraChange?.(this.cam)
      this.requestDraw(true, true)
    } else if (na) this.focusSha(shaA, 1)
    else if (nb) this.focusSha(shaB, 1)
  }

  clearOffsets() {
    this.offsets.clear()
    if (this.layout) {
      for (const n of this.layout.nodes) {
        if (!n) continue
        n.x = n.bx
        n.y = n.by
      }
    }
    this.cb.onOffsetsChange?.()
    this.requestDraw(true, true)
  }

  getCamera() { return { ...this.cam } }

  focusSha(sha: string, animateScale?: number) {
    if (!this.layout) return
    const idx = this.layout.bySha.get(sha)
    if (idx === undefined) return
    const n = this.layout.nodes[idx]
    this.cam.x = n.x
    this.cam.y = n.y
    if (animateScale) this.cam.scale = animateScale
    this.requestDraw(true, true)
  }

  resetView() {
    if (!this.layout || this.layout.count === 0) return
    if (this.layout.orientation === 'orbit') {
      // 最新提交（index 0, bx=0）位于视口偏右，左侧留给历史时间流；
      // 主链（世界 y=0）顶部留白 ORBIT_TOP_PAD，避免节点与上方标签被画布顶边裁切
      const c = orbitDefaultCamera(this.view, 1)
      this.cam.x = c.x
      this.cam.y = c.y
      this.cam.scale = c.scale
    } else {
      this.cam.scale = 1
      this.cam.x = -this.view.width * 0.36 / this.cam.scale
      this.cam.y = (this.view.height * 0.4) / this.cam.scale
    }
    this.cb.onCameraChange?.(this.cam)
    this.requestDraw(true, true)
  }

  private requestDraw(base: boolean, top: boolean) {
    this.dirtyBase = this.dirtyBase || base
    this.dirtyTop = this.dirtyTop || top
  }

  private loop = (ts: number) => {
    if (!this.running) return
    this.rafId = requestAnimationFrame(this.loop)

    // P3-2：每帧轻量检查 devicePixelRatio 变化（纯 DPR 变化 ResizeObserver 不会触发）
    const curDpr = Math.min(window.devicePixelRatio || 1, 2)
    if (Math.abs(curDpr - this.dpr) > 0.001) this.resize()

    const needDraw = this.dirtyBase || this.dirtyTop
    const dt = this.lastFrameTs > 0 ? ts - this.lastFrameTs : 16.7
    this.lastFrameTs = ts

    if (needDraw) {
      // 口径修正：计时包含 renderBase（含 HTML 标签池更新）+ renderTop 的全部 JS 绘制开销
      const t0 = performance.now()
      if (this.dirtyBase) {
        this.renderBase()
        this.dirtyBase = false
      }
      if (this.dirtyTop) {
        this.renderTop()
        this.dirtyTop = false
      }
      this.lastDrawMs = performance.now() - t0
      this.lastDrawTs = ts
      // 活动帧率按实际发生重绘的相邻帧间隔累计（首帧恢复绘制时不把长时间空闲间隔计入）
      if (this.lastActiveDrawEnd > 0 && ts - this.lastActiveDrawEnd < 100) {
        this.activeFpsAcc += dt
        this.activeFpsFrames++
      }
      this.lastActiveDrawEnd = ts
    }

    if (ts - this.lastStatsTs > 250) {
      if (this.activeFpsAcc > 0 && this.activeFpsFrames > 0) {
        this.fps = Math.round(1000 / (this.activeFpsAcc / this.activeFpsFrames))
      }
      this.activeFpsAcc = 0
      this.activeFpsFrames = 0
      this.lastStatsTs = ts
      this.cb.onStats?.({
        fps: this.fps,
        idle: ts - this.lastDrawTs > 500,
        drawMs: Math.round(this.lastDrawMs * 100) / 100,
        visibleNodes: this.lastVisCount,
        visibleEdges: this.lastEdgeCount,
        labelCount: this.lastLabelCount,
        scale: Math.round(this.cam.scale * 100) / 100
      })
    }
  }

  private lastActiveDrawEnd = 0

  /** 计算当前屏幕可见的候选节点下标列表（主轴候选区间过滤 sx/sy，并补入横向拖拽入视口的偏移节点） */
  private collectVisible(out: number[]): number {
    const st = this.layout
    out.length = 0
    if (!st || st.count === 0) return 0
    const [i0, i1] = visibleCandidateRange(st, this.cam, this.view, 420)
    const sxMin = -480
    const sxMax = this.view.width + 480
    const syMin = -60
    const syMax = this.view.height + 60
    const s = this.cam.scale
    const cx = this.cam.x
    const cy = this.cam.y
    const vw = this.view.width
    const vh = this.view.height
    for (let i = i0; i <= i1; i++) {
      const n = st.nodes[i]
      if (!n) continue
      const sx = (n.x - cx) * s + vw / 2
      if (sx < sxMin || sx > sxMax) continue
      const sy = (n.y - cy) * s + vh / 2
      if (sy >= syMin && sy <= syMax) out.push(i)
    }
    // 拖拽偏移节点数量通常很少：补画被横向拖出原主轴候选区间、但实际已进入视口的节点
    if (this.offsets.size > 0) {
      for (const sha of this.offsets.keys()) {
        const idx = st.bySha.get(sha)
        if (idx === undefined || (idx >= i0 && idx <= i1)) continue
        const n = st.nodes[idx]
        if (!n) continue
        const sx = (n.x - cx) * s + vw / 2
        if (sx < sxMin || sx > sxMax) continue
        const sy = (n.y - cy) * s + vh / 2
        if (sy >= syMin && sy <= syMax) out.push(idx)
      }
    }
    return out.length
  }

  private visBuf: number[] = []

  private renderBase() {
    const ctx = this.bctx
    const st = this.layout
    ctx.save()
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
    ctx.fillStyle = '#0d0f14'
    ctx.fillRect(0, 0, this.view.width, this.view.height)

    if (!st || st.count === 0) {
      ctx.restore()
      this.updateLabels([])
      return
    }

    const scale = this.cam.scale
    const w2sX = (wx: number) => (wx - this.cam.x) * scale + this.view.width / 2
    const w2sY = (wy: number) => (wy - this.cam.y) * scale + this.view.height / 2

    // 背景点阵（按屏幕网格绘制，开销极低）
    const grid = Math.max(22 * Math.min(scale, 1.5), 18)
    const ox = ((w2sX(0) % grid) + grid) % grid
    const oy = ((w2sY(0) % grid) + grid) % grid
    ctx.fillStyle = 'rgba(255,255,255,0.035)'
    for (let x = ox; x < this.view.width; x += grid) {
      for (let y = oy; y < this.view.height; y += grid) {
        ctx.fillRect(x, y, 1, 1)
      }
    }

    const visCount = this.collectVisible(this.visBuf)
    this.lastVisCount = visCount

    // 1) 画连线：按颜色分批合并 Path（最多 PALETTE.length 次 stroke）
    ctx.lineCap = 'round'
    const drawNodes = scale >= 0.25
    const lineWMain = Math.max(0.9, 1.8 * Math.min(scale, 1.4))
    const lineWBranch = Math.max(0.7, 1.25 * Math.min(scale, 1.4))

    let drawnEdges = 0
    for (let ci = 0; ci < PALETTE.length; ci++) {
      ctx.beginPath()
      let count = 0
      for (let k = 0; k < visCount; k++) {
        const childIdx = this.visBuf[k]
        const child = st.nodes[childIdx]
        const cis = st.childEdges[childIdx]
        if (!cis) continue
        for (let e = 0; e < cis.length; e++) {
          const edge = st.edges[cis[e]]
          const ciColor = child.isMain ? 0 : edge.colorIdx
          if (ciColor !== ci) continue
          const pIdx = st.bySha.get(edge.parentSha)
          const parent = pIdx !== undefined ? st.nodes[pIdx] : undefined
          // 粗略剔除两端都在屏幕外且连线不可能穿越屏幕的情况（父在子右侧屏幕外则跳过）
          if (parent) {
            const psx = w2sX(parent.x), psy = w2sY(parent.y)
            const csx = w2sX(child.x), csy = w2sY(child.y)
            if ((psx < -300 && csx < -300) || (psx > this.view.width + 300 && csx > this.view.width + 300) ||
                (psy < -300 && csy < -300) || (psy > this.view.height + 300 && csy > this.view.height + 300)) continue
          }
          const [x1, y1, c1x, c1y, c2x, c2y, x2, y2] = edgeGeometry(
            child, parent, st.orientation, edge.laneTo, st.laneGap, st.colGap
          )
          ctx.moveTo(w2sX(x1), w2sY(y1))
          ctx.bezierCurveTo(w2sX(c1x), w2sY(c1y), w2sX(c2x), w2sY(c2y), w2sX(x2), w2sY(y2))
          count++
        }
      }
      if (count > 0) {
        ctx.strokeStyle = PALETTE[ci]
        ctx.globalAlpha = ci === 0 ? 0.85 : 0.62
        ctx.lineWidth = ci === 0 ? lineWMain : lineWBranch
        ctx.stroke()
        drawnEdges += count
      }
    }
    ctx.globalAlpha = 1
    this.lastEdgeCount = drawnEdges

    // 2) 画节点：按颜色批量填充圆点（冲突来源高亮开启时，未命中节点淡化、命中节点保持全亮）
    const hlOn = this.hasConflictHighlight()
    if (!hlOn) {
      for (let ci = 0; ci < PALETTE.length; ci++) {
        ctx.beginPath()
        for (let k = 0; k < visCount; k++) {
          const n = st.nodes[this.visBuf[k]]
          if (n.virtual) continue
          const colorIdx = n.isMain ? 0 : n.colorIdx
          if (colorIdx !== ci) continue
          const sx = w2sX(n.x), sy = w2sY(n.y)
          const r = (n.isHead || n.tags.length ? 5 : 3.5) * Math.min(Math.max(scale, 0.35), 1.4)
          ctx.moveTo(sx + r, sy)
          ctx.arc(sx, sy, r, 0, Math.PI * 2)
        }
        ctx.fillStyle = PALETTE[ci]
        ctx.fill()
      }
    } else {
      for (let pass = 0; pass < 2; pass++) {
        ctx.globalAlpha = pass === 0 ? 0.22 : 1
        for (let ci = 0; ci < PALETTE.length; ci++) {
          ctx.beginPath()
          let cnt = 0
          for (let k = 0; k < visCount; k++) {
            const n = st.nodes[this.visBuf[k]]
            if (n.virtual) continue
            const match = this.isHlMatch(n.sha)
            if ((pass === 1) !== match) continue
            const colorIdx = n.isMain ? 0 : n.colorIdx
            if (colorIdx !== ci) continue
            const sx = w2sX(n.x), sy = w2sY(n.y)
            const r = (n.isHead || n.tags.length ? 5 : 3.5) * Math.min(Math.max(scale, 0.35), 1.4)
            ctx.moveTo(sx + r, sy)
            ctx.arc(sx, sy, r, 0, Math.PI * 2)
            cnt++
          }
          if (cnt > 0) {
            ctx.fillStyle = PALETTE[ci]
            ctx.fill()
          }
        }
      }
      ctx.globalAlpha = 1
    }

    // 虚拟节点：空心虚线圆环（工作区青 / Stash 琥珀）
    for (let k = 0; k < visCount; k++) {
      const n = st.nodes[this.visBuf[k]]
      if (!n.virtual) continue
      const sx = w2sX(n.x), sy = w2sY(n.y)
      const col = n.virtual === 'worktree' ? '#5eead4' : '#fbbf24'
      ctx.save()
      ctx.setLineDash([3, 2.5])
      ctx.lineWidth = 1.8
      ctx.strokeStyle = col
      ctx.fillStyle = '#0d0f14'
      ctx.beginPath()
      ctx.arc(sx, sy, (n.virtual === 'worktree' ? 8 : 6) * Math.min(Math.max(scale, 0.5), 1.4), 0, Math.PI * 2)
      ctx.fill()
      ctx.stroke()
      ctx.restore()
    }

    // 分支头/标签/合并节点外环（仅高 scale 绘制）
    if (drawNodes && scale >= 0.42) {
      ctx.lineWidth = 1.2
      for (let k = 0; k < visCount; k++) {
        const n = st.nodes[this.visBuf[k]]
        if (n.virtual) continue
        if (!n.isHead && n.tags.length === 0 && !n.isMerge) continue
        const sx = w2sX(n.x), sy = w2sY(n.y)
        const colorIdx = n.isMain ? 0 : n.colorIdx
        ctx.beginPath()
        ctx.arc(sx, sy, (n.isHead || n.tags.length ? 5 : 4.5) * Math.min(scale, 1.3) + 3.5, 0, Math.PI * 2)
        ctx.strokeStyle = n.tags.length ? '#fbbf24' : PALETTE[colorIdx]
        ctx.globalAlpha = 0.65
        ctx.stroke()
      }
      ctx.globalAlpha = 1
    }
    ctx.restore()

    this.updateLabelsFromIndices(st, this.visBuf)
  }

  private traceCurve(ctx: CanvasRenderingContext2D, x1: number, y1: number, c1x: number, c1y: number, c2x: number, c2y: number, x2: number, y2: number) {
    const s = this.cam.scale
    ctx.moveTo((x1 - this.cam.x) * s + this.view.width / 2, (y1 - this.cam.y) * s + this.view.height / 2)
    ctx.bezierCurveTo(
      (c1x - this.cam.x) * s + this.view.width / 2, (c1y - this.cam.y) * s + this.view.height / 2,
      (c2x - this.cam.x) * s + this.view.width / 2, (c2y - this.cam.y) * s + this.view.height / 2,
      (x2 - this.cam.x) * s + this.view.width / 2, (y2 - this.cam.y) * s + this.view.height / 2
    )
  }

  private renderTop() {
    const ctx = this.tctx
    const st = this.layout
    ctx.save()
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
    ctx.clearRect(0, 0, this.view.width, this.view.height)
    if (!st || st.count === 0) { ctx.restore(); return }

    const s = this.cam.scale
    const w2sX = (wx: number) => (wx - this.cam.x) * s + this.view.width / 2
    const w2sY = (wy: number) => (wy - this.cam.y) * s + this.view.height / 2

    // 1) PR / 冲突 / 合并预检关系弧线（仅当两端节点都在加载列表中）
    this.badgeRects.length = 0
    for (const link of this.links) {
      const si = st.bySha.get(link.sourceSha)
      const ti = st.bySha.get(link.targetSha)
      if (si === undefined || ti === undefined) continue
      const sn = st.nodes[si], tn = st.nodes[ti]
      const color = REL_COLORS[link.status]
      const bow = st.orientation === 'orbit' ? Math.min(Math.abs(sn.x - tn.x) * 0.22, 220) + 46 : Math.min(Math.abs(sn.y - tn.y) * 0.2, 180) + 40
      let c1x: number, c1y: number, c2x: number, c2y: number, mx: number, my: number
      if (st.orientation === 'orbit') {
        c1x = sn.x + (tn.x - sn.x) * 0.3
        c1y = sn.y - bow
        c2x = sn.x + (tn.x - sn.x) * 0.7
        c2y = tn.y - bow
      } else {
        c1x = sn.x + bow * 0.5
        c1y = sn.y + (tn.y - sn.y) * 0.25
        c2x = tn.x + bow * 0.5
        c2y = tn.y - (tn.y - sn.y) * 0.25
      }
      mx = (sn.x + tn.x) / 2 + (st.orientation === 'orbit' ? 0 : bow * 0.38)
      my = (sn.y + tn.y) / 2 - (st.orientation === 'orbit' ? bow * 0.74 : 0)

      const msx = w2sX(mx), msy = w2sY(my)
      // 标签在屏幕附近或两端可见时才画（粗略剔除）
      if (msx < -200 || msx > this.view.width + 200 || msy < -200 || msy > this.view.height + 200) continue

      ctx.beginPath()
      this.traceCurve(ctx, sn.x, sn.y - 8, c1x, c1y, c2x, c2y, tn.x, tn.y - 8)
      ctx.strokeStyle = color
      ctx.lineWidth = link.status === 'clean' ? 2.2 : link.status === 'conflict' ? 2 : 1.5
      ctx.setLineDash(
        link.status === 'clean' ? [] : link.status === 'conflict' ? [4, 4] : [6, 5]
      )
      ctx.globalAlpha = this.hoverLink === link ? 1 : 0.88
      ctx.stroke()
      ctx.setLineDash([])
      ctx.globalAlpha = 1

      // 绘制关系胶囊徽章（支持 hover 显示冲突文件详情）
      const label = link.label
      ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
      const tw = ctx.measureText(label).width + 14
      const bx = msx - tw / 2, by = msy - 10
      ctx.fillStyle = this.hoverLink === link ? '#1b2330' : '#11141b'
      ctx.strokeStyle = color
      ctx.lineWidth = this.hoverLink === link ? 1.6 : 1
      ctx.beginPath()
      ctx.roundRect(bx, by, tw, 20, 5)
      ctx.fill()
      ctx.stroke()
      ctx.fillStyle = color
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(label, msx, msy + 0.5)
      this.badgeRects.push({ x: bx, y: by - 4, w: tw, h: 28, link })
    }

    // 1.5) M3-C 冲突来源 / M4-A 分叉归因高亮：只遍历视口候选区间，O(visible)，不扫 10 万全图
    if (this.hasConflictHighlight()) {
      const vc = this.collectVisible(this.topVisBuf)
      const r = 8.5 * Math.min(Math.max(s, 0.45), 1.4) + 3
      if (this.hlMode === 'divergence') {
        // 先画两条分叉链路上的连线（当前可见节点指向其父且两端属于同侧集合或 merge-base）
        for (const side of [0, 1] as const) {
          const set = side === 0 ? this.hlSource : this.hlTarget
          const col = side === 0 ? '#2bb8a8' : '#fbbf24'
          ctx.beginPath()
          for (let k = 0; k < vc; k++) {
            const n = st.nodes[this.topVisBuf[k]]
            if (!set.has(n.sha)) continue
            const cis = st.childEdges[this.topVisBuf[k]] || []
            for (const ei of cis) {
              const e = st.edges[ei]
              const pi = st.bySha.get(e.parentSha)
              const p = pi !== undefined ? st.nodes[pi] : undefined
              if (!p) continue
              if (!set.has(p.sha) && p.sha !== this.hlBaseSha) continue
              const csx = w2sX(n.x), csy = w2sY(n.y), psx = w2sX(p.x), psy = w2sY(p.y)
              if ((csx < -250 && psx < -250) || (csx > this.view.width + 250 && psx > this.view.width + 250)) continue
              const [x1, y1, c1x, c1y, c2x, c2y, x2, y2] = edgeGeometry(n, p, st.orientation, e.laneTo, st.laneGap, st.colGap)
              this.traceCurve(ctx, x1, y1, c1x, c1y, c2x, c2y, x2, y2)
            }
          }
          ctx.strokeStyle = col
          ctx.lineWidth = 2.8
          ctx.globalAlpha = 0.92
          ctx.stroke()
        }
        // 再画独有提交外环与共同祖先双环
        ctx.globalAlpha = 0.95
        ctx.lineWidth = 2.4
        for (let k = 0; k < vc; k++) {
          const n = st.nodes[this.topVisBuf[k]]
          const sx = w2sX(n.x), sy = w2sY(n.y)
          if (n.sha === this.hlBaseSha) {
            ctx.beginPath()
            ctx.arc(sx, sy, r + 4, 0, Math.PI * 2)
            ctx.strokeStyle = '#f8fafc'
            ctx.lineWidth = 2.4
            ctx.stroke()
            ctx.beginPath()
            ctx.arc(sx, sy, Math.max(3, r - 2), 0, Math.PI * 2)
            ctx.strokeStyle = '#5eead4'
            ctx.lineWidth = 1.6
            ctx.stroke()
            ctx.lineWidth = 2.4
            continue
          }
          const inA = this.hlSource.has(n.sha)
          const inB = this.hlTarget.has(n.sha)
          if (!inA && !inB) continue
          ctx.beginPath()
          ctx.arc(sx, sy, r, 0, Math.PI * 2)
          ctx.strokeStyle = inA ? '#2bb8a8' : '#fbbf24'
          ctx.stroke()
        }
      } else {
        ctx.globalAlpha = 0.95
        ctx.lineWidth = 2.4
        for (let k = 0; k < vc; k++) {
          const n = st.nodes[this.topVisBuf[k]]
          const inS = this.hlSource.has(n.sha)
          const inT = this.hlTarget.has(n.sha)
          if (!inS && !inT) continue
          const sx = w2sX(n.x), sy = w2sY(n.y)
          ctx.beginPath()
          ctx.arc(sx, sy, r, 0, Math.PI * 2)
          ctx.strokeStyle = inS ? '#f87171' : '#fbbf24'
          ctx.stroke()
          if (inS && inT) {
            ctx.beginPath()
            ctx.arc(sx, sy, Math.max(3, r - 4), 0, Math.PI * 2)
            ctx.strokeStyle = '#fbbf24'
            ctx.lineWidth = 1.4
            ctx.stroke()
            ctx.lineWidth = 2.4
          }
        }
      }
      ctx.globalAlpha = 1
    }

    // 2) Hover 关联边高亮（使用邻接索引 O(degree)）
    const activeSha = this.hoverSha || (this.selected.length === 1 ? this.selected[0] : null)
    if (activeSha) {
      const idx = st.bySha.get(activeSha)
      if (idx !== undefined) {
        const node = st.nodes[idx]
        const edgeSet = new Set<number>([
          ...(st.childEdges[idx] || []),
          ...(st.parentEdges.get(activeSha) || [])
        ])
        ctx.beginPath()
        for (const ei of edgeSet) {
          const e = st.edges[ei]
          const child = st.nodes[e.childIndex]
          const pi = st.bySha.get(e.parentSha)
          const parent = pi !== undefined ? st.nodes[pi] : undefined
          const [x1, y1, c1x, c1y, c2x, c2y, x2, y2] = edgeGeometry(child, parent, st.orientation, e.laneTo, st.laneGap, st.colGap)
          this.traceCurve(ctx, x1, y1, c1x, c1y, c2x, c2y, x2, y2)
        }
        ctx.strokeStyle = '#5eead4'
        ctx.lineWidth = 2.4
        ctx.globalAlpha = 0.95
        ctx.stroke()
        ctx.globalAlpha = 1
        // hover 节点外圈
        ctx.beginPath()
        ctx.arc(w2sX(node.x), w2sY(node.y), 11, 0, Math.PI * 2)
        ctx.strokeStyle = '#5eead4'
        ctx.lineWidth = 1.5
        ctx.stroke()
      }
    }

    // 3) 选中环（支持 2 个对比序号徽标）
    this.selected.forEach((sha, order) => {
      const idx = st.bySha.get(sha)
      if (idx === undefined) return
      const n = st.nodes[idx]
      const sx = w2sX(n.x), sy = w2sY(n.y)
      ctx.beginPath()
      ctx.arc(sx, sy, 13, 0, Math.PI * 2)
      ctx.strokeStyle = '#5eead4'
      ctx.lineWidth = 2
      ctx.stroke()
      ctx.fillStyle = '#0f3d38'
      ctx.beginPath()
      ctx.arc(sx + 12, sy - 12, 9, 0, Math.PI * 2)
      ctx.fill()
      ctx.strokeStyle = '#5eead4'
      ctx.lineWidth = 1
      ctx.stroke()
      ctx.fillStyle = '#e6fffa'
      ctx.font = '700 11px ui-monospace, monospace'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(String(order + 1), sx + 12, sy - 11.5)
    })

    ctx.restore()
  }

  private updateLabelsFromIndices(st: LayoutState, indices: number[]) {
    if (this.cam.scale < 0.36) {
      this.updateLabels([])
      return
    }
    // 挑有内容的标签（冲突高亮开启时优先分配槽位给命中来源节点），避免过度密集
    const picked: number[] = []
    const scale = this.cam.scale
    const hlOn = this.hasConflictHighlight()
    if (hlOn) {
      for (let k = 0; k < indices.length && picked.length < MAX_LABEL_SLOTS; k++) {
        const i = indices[k]
        if (this.isHlMatch(st.nodes[i].sha)) picked.push(i)
      }
    }
    for (let k = 0; k < indices.length && picked.length < MAX_LABEL_SLOTS; k++) {
      const i = indices[k]
      const n = st.nodes[i]
      if (hlOn && this.isHlMatch(n.sha)) continue
      if (scale < 0.55 && n.branches.length === 0 && n.tags.length === 0 && !n.isHead) continue
      picked.push(i)
    }
    this.updateLabels(picked.map(i => st.nodes[i]))
  }

  private updateLabels(nodes: LayoutNode[]) {
    const keep = new Set<string>()
    const compact = this.cam.scale < 0.62
    for (const n of nodes) {
      keep.add(n.sha)
      let slotIdx = this.activeSlots.get(n.sha)
      if (slotIdx === undefined) {
        if (this.freeSlots.length === 0) {
          for (const k of Array.from(this.activeSlots.keys())) {
            if (!keep.has(k)) { this.releaseSlot(k); break }
          }
        }
        if (this.freeSlots.length === 0) continue
        slotIdx = this.freeSlots.pop()!
        this.activeSlots.set(n.sha, slotIdx)
      }
      const slot = this.labelPool[slotIdx]
      const targetOpacity = this.hasConflictHighlight() && !this.isHlMatch(n.sha) ? '0.32' : '1'
      if (slot.el.style.opacity !== targetOpacity) slot.el.style.opacity = targetOpacity
      if (slot.sha !== n.sha) {
        slot.sha = n.sha
        slot.metaEl.textContent = n.virtual === 'worktree' ? '未提交快照' : n.sha.slice(0, 7)
      }
      // 文本仅在内容变化时写入：分支引用移动、HEAD 切换、工作区统计更新也能立即刷新标签
      const refText = n.virtual === 'worktree'
        ? '工作区未提交'
        : [...n.branches, ...(n.tags.length ? n.tags.map(t => `✦ ${t}`) : [])].join('  ')
      if (slot.refsEl.textContent !== refText) {
        slot.refsEl.textContent = refText
        slot.refsEl.style.display = refText ? '' : 'none'
        slot.refsEl.style.color = n.virtual === 'stash' || (n.branches.length === 0 && n.tags.length > 0) ? '#fbbf24' : '#5eead4'
      }
      if (slot.msgEl.textContent !== n.subject) slot.msgEl.textContent = n.subject
      if (slot.compact !== compact) {
        slot.compact = compact
        slot.msgEl.style.display = compact ? 'none' : ''
      }
      const sx = (n.x - this.cam.x) * this.cam.scale + this.view.width / 2
      const sy = (n.y - this.cam.y) * this.cam.scale + this.view.height / 2
      slot.el.style.display = ''
      const tf = `translate3d(${Math.round(sx - 95)}px, ${Math.round(sy - 52)}px, 0)`
      if (slot.lastTf !== tf) {
        slot.el.style.transform = tf
        slot.lastTf = tf
      }
    }

    for (const key of Array.from(this.activeSlots.keys())) {
      if (!keep.has(key)) this.releaseSlot(key)
    }
    this.lastLabelCount = nodes.length
  }

  private releaseSlot(sha: string) {
    const idx = this.activeSlots.get(sha)
    if (idx === undefined) return
    this.activeSlots.delete(sha)
    const slot = this.labelPool[idx]
    slot.el.style.display = 'none'
    slot.sha = ''
    slot.metaEl.dataset.v = ''
    this.freeSlots.push(idx)
  }

  private hitTest(clientX: number, clientY: number): LayoutNode | null {
    const rect = this.stage.getBoundingClientRect()
    const sx = clientX - rect.left
    const sy = clientY - rect.top
    if (!this.layout || this.layout.count === 0) return null
    const visCount = this.collectVisible(this.visBuf)
    let best: LayoutNode | null = null
    let bestD2 = 14 * 14
    for (let k = 0; k < visCount; k++) {
      const n = this.layout.nodes[this.visBuf[k]]
      const nx = (n.x - this.cam.x) * this.cam.scale + this.view.width / 2
      const ny = (n.y - this.cam.y) * this.cam.scale + this.view.height / 2
      const d2 = (nx - sx) * (nx - sx) + (ny - sy) * (ny - sy)
      if (d2 < bestD2) { bestD2 = d2; best = n }
    }
    return best
  }

  private hitTestBadge(clientX: number, clientY: number): RelationLink | null {
    const rect = this.stage.getBoundingClientRect()
    const sx = clientX - rect.left
    const sy = clientY - rect.top
    for (let i = this.badgeRects.length - 1; i >= 0; i--) {
      const b = this.badgeRects[i]
      if (sx >= b.x && sx <= b.x + b.w && sy >= b.y && sy <= b.y + b.h) return b.link
    }
    return null
  }

  private hideBadgeTooltip() {
    if (this.tooltipEl.style.display !== 'none') this.tooltipEl.style.display = 'none'
    if (this.hoverLink !== null) {
      this.hoverLink = null
      this.tipLink = null
      this.requestDraw(false, true)
    }
  }

  private updateBadgeTooltip(link: RelationLink | null, clientX: number, clientY: number) {
    if (!link) {
      this.hideBadgeTooltip()
      return
    }
    if (this.hoverLink !== link) {
      this.hoverLink = link
      this.requestDraw(false, true)
    }
    if (this.tipLink !== link) {
      this.tipLink = link
      this.tooltipEl.textContent = ''
      const title = document.createElement('div')
      title.className = 'orb-tip-title'
      title.textContent = link.label
      this.tooltipEl.appendChild(title)
      if (link.detailHint) {
        const sub = document.createElement('div')
        sub.className = 'orb-tip-sub'
        sub.textContent = link.detailHint
        this.tooltipEl.appendChild(sub)
      }
      if (link.conflictFiles && link.conflictFiles.length > 0) {
        const list = document.createElement('div')
        list.className = 'orb-tip-files mono'
        const shown = link.conflictFiles.slice(0, 10)
        for (const f of shown) {
          const row = document.createElement('div')
          row.className = 'orb-tip-file'
          row.textContent = f
          list.appendChild(row)
        }
        if (link.conflictFiles.length > shown.length) {
          const more = document.createElement('div')
          more.className = 'orb-tip-more'
          more.textContent = `… 共 ${link.conflictFiles.length} 个文件，完整列表见右侧预检卡片`
          list.appendChild(more)
        }
        this.tooltipEl.appendChild(list)
      }
      this.tooltipEl.style.display = 'block'
    }
    const rect = this.stage.getBoundingClientRect()
    const tw = this.tooltipEl.offsetWidth || 240
    const th = this.tooltipEl.offsetHeight || 80
    let left = clientX - rect.left + 14
    let top = clientY - rect.top + 18
    if (left + tw > this.view.width - 8) left = Math.max(8, left - tw - 28)
    if (top + th > this.view.height - 8) top = Math.max(8, top - th - 24)
    this.tooltipEl.style.left = `${Math.round(left)}px`
    this.tooltipEl.style.top = `${Math.round(top)}px`
  }

  private onPointerDown = (e: PointerEvent) => {
    this.hideBadgeTooltip()
    if (e.button !== 0 && e.button !== 1) return
    const n = e.button === 0 ? this.hitTest(e.clientX, e.clientY) : null
    this.drag.pointerId = e.pointerId
    this.drag.moved = false
    this.drag.startX = e.clientX
    this.drag.startY = e.clientY
    this.drag.camX = this.cam.x
    this.drag.camY = this.cam.y
    if (n) {
      this.drag.mode = 'node'
      this.drag.nodeSha = n.sha
      this.drag.nodeOrigX = n.bx
      this.drag.nodeOrigY = n.by
      this.drag.baseDx = n.x - n.bx
      this.drag.baseDy = n.y - n.by
    } else {
      this.drag.mode = 'pan'
    }
    this.stage.style.cursor = 'grabbing'
  }

  private onPointerMove = (e: PointerEvent) => {
    if (this.drag.mode !== '') {
      const dx = e.clientX - this.drag.startX
      const dy = e.clientY - this.drag.startY
      if (!this.drag.moved && Math.hypot(dx, dy) > 4) {
        this.drag.moved = true
        this.stage.setPointerCapture(e.pointerId)
      }
      if (!this.drag.moved) return

      if (this.drag.mode === 'pan') {
        this.cam.x = this.drag.camX - dx / this.cam.scale
        this.cam.y = this.drag.camY - dy / this.cam.scale
        this.cb.onCameraChange?.(this.cam)
        this.requestDraw(true, true)
      } else if (this.drag.mode === 'node' && this.layout) {
        const idx = this.layout.bySha.get(this.drag.nodeSha)
        if (idx !== undefined) {
          const n = this.layout.nodes[idx]
          n.x = n.bx + this.drag.baseDx + dx / this.cam.scale
          n.y = n.by + this.drag.baseDy + dy / this.cam.scale
          this.offsets.set(n.sha, { dx: n.x - n.bx, dy: n.y - n.by })
          this.requestDraw(true, true)
        }
      }
      return
    }
    // 非拖拽 hover：优先命中关系弧徽章
    const badge = this.hitTestBadge(e.clientX, e.clientY)
    if (badge) {
      this.stage.style.cursor = 'pointer'
      this.updateBadgeTooltip(badge, e.clientX, e.clientY)
      return
    }
    this.updateBadgeTooltip(null, e.clientX, e.clientY)
    const n = this.hitTest(e.clientX, e.clientY)
    const sha = n ? n.sha : null
    this.stage.style.cursor = sha ? 'pointer' : 'grab'
    if (sha !== this.hoverSha) {
      this.hoverSha = sha
      this.cb.onHoverChange?.(sha)
      this.requestDraw(false, true)
    }
  }

  private onPointerUp = (e: PointerEvent) => {
    if (this.drag.mode === '') return
    const wasMoved = this.drag.moved
    const mode = this.drag.mode
    const sha = this.drag.nodeSha
    this.drag.mode = ''
    this.stage.style.cursor = 'grab'
    if (this.stage.hasPointerCapture(e.pointerId)) this.stage.releasePointerCapture(e.pointerId)
    if (!wasMoved && e.button === 0) {
      const badge = this.hitTestBadge(e.clientX, e.clientY)
      if (badge) {
        this.cb.onBadgeClick?.(badge)
        return
      }
      const n = mode === 'node' ? sha : this.hitTest(e.clientX, e.clientY)?.sha ?? null
      if (n) this.cb.onNodeClick?.(n, e.shiftKey || e.ctrlKey || e.metaKey)
    }
  }

  private onPointerLeave = () => {
    this.hideBadgeTooltip()
    if (this.drag.mode === '') {
      this.hoverSha = null
      this.cb.onHoverChange?.(null)
      this.requestDraw(false, true)
    }
  }

  private onWheel = (e: WheelEvent) => {
    e.preventDefault()
    this.hideBadgeTooltip()
    const rect = this.stage.getBoundingClientRect()
    const sx = e.clientX - rect.left
    const sy = e.clientY - rect.top
    if (e.shiftKey) {
      this.cam.x += (e.deltaY + e.deltaX) / this.cam.scale
    } else {
      const factor = Math.exp(-e.deltaY * 0.0014)
      const nextScale = Math.min(3.5, Math.max(0.06, this.cam.scale * factor))
      // 以鼠标位置为中心缩放
      const wx = (sx - this.view.width / 2) / this.cam.scale + this.cam.x
      const wy = (sy - this.view.height / 2) / this.cam.scale + this.cam.y
      this.cam.scale = nextScale
      this.cam.x = wx - (sx - this.view.width / 2) / nextScale
      this.cam.y = wy - (sy - this.view.height / 2) / nextScale
    }
    this.cb.onCameraChange?.(this.cam)
    this.requestDraw(true, true)
  }

  private onDblClick = (e: MouseEvent) => {
    const n = this.hitTest(e.clientX, e.clientY)
    if (n) this.focusSha(n.sha, 1)
  }
}

