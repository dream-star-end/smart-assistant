/**
 * ModelSelector 弹层/Sheet 懒加载壳（OCV5-817 首屏体积预算优化）：
 * - 默认移出首屏同步入口闭包（仅在打开或空闲预热时加载）；
 * - 一旦模块就绪，lazy 工厂返回同步 thenable，React 当场解析不挂起、不闪白；
 * - 供 appLazyViews.tsx 与单测按需调用 preloadModelSelectorPanel() 预热。
 */
import type { ComponentProps } from 'react'
import { LazyBoundary } from './ChunkErrorBoundary'
import { createRetryableLazy } from './ui/retryableLazy'
import { readNetworkInformation, shouldPrefetchCenters } from '../lib/prefetchPolicy'

type PanelModule = typeof import('./ModelSelectorPanel')
export type ModelSelectorPanelProps = ComponentProps<PanelModule['ModelSelectorPanel']>

let pendingPanel: Promise<PanelModule> | null = null

function loadPanelModule(): Promise<PanelModule> {
  if (!pendingPanel) {
    pendingPanel = import('./ModelSelectorPanel').catch((err: unknown) => {
      pendingPanel = null
      throw err
    })
  }
  return pendingPanel
}

const LazyPanel = createRetryableLazy(() =>
  loadPanelModule().then((mod) => ({ default: mod.ModelSelectorPanel })),
)

export async function preloadModelSelectorPanel(): Promise<PanelModule> {
  const [mod] = await Promise.all([loadPanelModule(), LazyPanel.preload()])
  return mod
}

if (typeof window !== 'undefined') {
  const triggerPreload = () => {
    if (!shouldPrefetchCenters(readNetworkInformation())) return
    void LazyPanel.preload().catch(() => {})
  }
  const idle = (window as Window & { requestIdleCallback?: (cb: () => void) => number })
    .requestIdleCallback
  if (idle) idle(triggerPreload)
  else window.setTimeout(triggerPreload, 10)
}

export function LazyModelSelectorPanel(props: ModelSelectorPanelProps) {
  return (
    <LazyBoundary fallback={null}>
      <LazyPanel {...props} />
    </LazyBoundary>
  )
}
