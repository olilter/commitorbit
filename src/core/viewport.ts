import type { LayoutNode, LayoutState } from './layout'

export interface Camera {
  x: number
  y: number
  scale: number
}

export interface ViewRect {
  width: number
  height: number
}

export function worldToScreen(wx: number, wy: number, cam: Camera, view: ViewRect): [number, number] {
  return [(wx - cam.x) * cam.scale + view.width / 2, (wy - cam.y) * cam.scale + view.height / 2]
}

export function screenToWorld(sx: number, sy: number, cam: Camera, view: ViewRect): [number, number] {
  return [(sx - view.width / 2) / cam.scale + cam.x, (sy - view.height / 2) / cam.scale + cam.y]
}

/**
 * 利用 index 与主轴世界坐标的严格线性关系直接算出候选下标区间，
 * 时间复杂度与总提交数无关（O(1) 求区间 + 仅遍历可见候选）。
 */
export function visibleCandidateRange(
  state: LayoutState,
  cam: Camera,
  view: ViewRect,
  margin = 320
): [number, number] {
  if (state.count === 0) return [0, 0]
  const [wxMin, wyMin] = screenToWorld(-margin, -margin, cam, view)
  const [wxMax, wyMax] = screenToWorld(view.width + margin, view.height + margin, cam, view)

  let iStart: number
  let iEnd: number
  if (state.orientation === 'orbit') {
    // bx = -i * colGap → wxMin <= -i*colGap <= wxMax
    const lo = Math.ceil(-wxMax / state.colGap)
    const hi = Math.floor(-wxMin / state.colGap)
    iStart = Math.max(0, lo)
    iEnd = Math.min(state.count - 1, hi)
  } else {
    // by = i * laneGap
    const lo = Math.ceil(wyMin / state.laneGap)
    const hi = Math.floor(wyMax / state.laneGap)
    iStart = Math.max(0, lo)
    iEnd = Math.min(state.count - 1, hi)
  }
  return [iStart, Math.max(iStart - 1, iEnd)]
}

export function isNodeInView(n: LayoutNode, cam: Camera, view: ViewRect, margin = 60): boolean {
  const sx = (n.x - cam.x) * cam.scale + view.width / 2
  const sy = (n.y - cam.y) * cam.scale + view.height / 2
  return sx >= -margin && sx <= view.width + margin && sy >= -margin && sy <= view.height + margin
}
