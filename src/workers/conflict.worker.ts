// M4-B 行级冲突归因 Web Worker：把补丁解析与区间分析移出 UI 主线程，超大或超密补丁不卡界面。
import { analyzeConflictOverlap } from '../core/conflict'

export interface ConflictWorkerRequest {
  id: number
  file: string
  targetPatch: string
  sourcePatch: string
  opts: {
    mergeBase?: string | null
    targetLabel?: string
    sourceLabel?: string
  }
}

self.onmessage = (ev: MessageEvent<ConflictWorkerRequest>) => {
  const { id, file, targetPatch, sourcePatch, opts } = ev.data
  try {
    const result = analyzeConflictOverlap(file, targetPatch, sourcePatch, opts)
    self.postMessage({ id, ok: true, result })
  } catch (err) {
    self.postMessage({ id, ok: false, error: err instanceof Error ? err.message : String(err) })
  }
}
