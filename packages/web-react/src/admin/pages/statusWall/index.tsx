import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError } from '../../../lib/api/http'
import { getRsiCockpitOverview } from '../../../lib/api/rsiCockpitApi'
import { getSystemEvalOverview } from '../../../lib/api/systemEvalApi'
import {
  isValidTraceId,
  lookupTraceWaterfall,
  normalizeTraceId,
} from '../../../lib/api/traceWaterfallApi'
import { adminSession } from '../../auth'
import { adminGet } from '../../lib/adminApi'
import { useAdminPoll } from '../../lib/useAdminPoll'
import { useAdminRoute } from '../../router'
import type { AlertsSummary } from '../dashboard/DashboardPanels'
import type { Diagnostics } from '../health/promMetrics'
import { StatusWallView } from './StatusWallView'
import type {
  StatusWallAccountPool,
  StatusWallActivityStats,
  StatusWallHostsUtil,
  StatusWallOpsOverview,
  StatusWallReqBucket,
  StatusWallSnapshot,
  StatusWallTraceState,
  StatusWallWindowDays,
} from './types'

const settledValue = <T,>(r: PromiseSettledResult<T>): T | null =>
  r.status === 'fulfilled' ? r.value : null

const settledRows = <T,>(r: PromiseSettledResult<{ rows: T[] }>): T[] | null =>
  r.status === 'fulfilled' ? (r.value?.rows ?? []) : null

function describeErr(err: unknown, fallback: string): string {
  if (err instanceof ApiError) return err.message || fallback
  return err instanceof Error && err.message ? err.message : fallback
}

export default function StatusWallPage() {
  const { navigate } = useAdminRoute()
  const [windowDays, setWindowDays] = useState<StatusWallWindowDays>(7)
  const [autoRefresh, setAutoRefresh] = useState(true)
  const [fullscreen, setFullscreen] = useState(false)
  const [traceState, setTraceState] = useState<StatusWallTraceState>({
    query: '',
    loading: false,
    error: null,
    result: null,
  })
  const traceAbortRef = useRef<AbortController | null>(null)

  const poll = useAdminPoll<StatusWallSnapshot>(
    async () => {
      const settled = await Promise.allSettled([
        adminGet<StatusWallOpsOverview>('/ops-overview'),
        adminGet<Diagnostics>('/diagnostics'),
        adminGet<StatusWallActivityStats>('/stats/dau', { window: '24h' }),
        adminGet<{ rows: StatusWallReqBucket[] }>('/stats/request-series', { hours: 24 }),
        adminGet<StatusWallAccountPool>('/stats/account-pool'),
        adminGet<StatusWallHostsUtil>('/stats/hosts-utilization'),
        adminGet<AlertsSummary>('/stats/alerts-summary'),
        getSystemEvalOverview(adminSession, { windowDays }),
        getRsiCockpitOverview(adminSession, { windowDays }),
      ])

      const names = [
        'ops-overview',
        'diagnostics',
        'dau',
        'request-series',
        'account-pool',
        'hosts-utilization',
        'alerts-summary',
        'system-eval',
        'rsi-cockpit',
      ]
      const failedNames: string[] = []
      let ok = 0
      settled.forEach((res, idx) => {
        if (res.status === 'fulfilled') ok += 1
        else failedNames.push(names[idx] ?? `source-${idx}`)
      })

      return {
        fetchedAt: new Date().toISOString(),
        opsOverview: settledValue(settled[0]),
        diagnostics: settledValue(settled[1]),
        dau: settledValue(settled[2]),
        reqSeries: settledRows(settled[3]),
        pool: settledValue(settled[4]),
        hosts: settledValue(settled[5]),
        alertsSummary: settledValue(settled[6]),
        systemEval: settledValue(settled[7]),
        rsiCockpit: settledValue(settled[8]),
        sourceStatus: { total: settled.length, ok, failedNames },
      }
    },
    { intervalMs: autoRefresh ? 15_000 : 0, deps: [windowDays] },
  )

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && fullscreen) {
        setFullscreen(false)
        if (document.fullscreenElement) {
          void document.exitFullscreen().catch(() => {})
        }
      }
    }
    const onFsChange = () => {
      if (!document.fullscreenElement) setFullscreen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    document.addEventListener('fullscreenchange', onFsChange)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('fullscreenchange', onFsChange)
    }
  }, [fullscreen])

  useEffect(() => {
    return () => {
      traceAbortRef.current?.abort()
    }
  }, [])

  const handleToggleFullscreen = useCallback(() => {
    setFullscreen((prev) => {
      const next = !prev
      if (next) {
        if (typeof document.documentElement.requestFullscreen === 'function') {
          void document.documentElement.requestFullscreen().catch(() => {})
        }
      } else if (document.fullscreenElement) {
        void document.exitFullscreen().catch(() => {})
      }
      return next
    })
  }, [])

  const handleTraceSubmit = useCallback(async () => {
    const clean = normalizeTraceId(traceState.query)
    if (!isValidTraceId(clean)) {
      setTraceState((s) => ({
        ...s,
        error: '请输入有效的请求编号（8–128 位字母、数字、下划线或连字符）',
        result: null,
      }))
      return
    }
    traceAbortRef.current?.abort()
    const controller = new AbortController()
    traceAbortRef.current = controller
    setTraceState((s) => ({ ...s, loading: true, error: null }))
    try {
      const res = await lookupTraceWaterfall(adminSession, clean, {
        signal: controller.signal,
      })
      if (controller.signal.aborted) return
      setTraceState((s) => ({ ...s, loading: false, error: null, result: res }))
    } catch (err) {
      if (controller.signal.aborted) return
      setTraceState((s) => ({
        ...s,
        loading: false,
        error: describeErr(err, '未找到该请求编号或查询失败'),
        result: null,
      }))
    }
  }, [traceState.query])

  const handleOpenTraceDetail = useCallback(
    (traceId: string) => {
      if (fullscreen) {
        setFullscreen(false)
        if (document.fullscreenElement) {
          void document.exitFullscreen().catch(() => {})
        }
      }
      navigate('traceWaterfall', { traceId })
    },
    [fullscreen, navigate],
  )

  const handleNavigate = useCallback(
    (tab: string) => {
      if (fullscreen) {
        setFullscreen(false)
        if (document.fullscreenElement) {
          void document.exitFullscreen().catch(() => {})
        }
      }
      navigate(tab)
    },
    [fullscreen, navigate],
  )

  return (
    <StatusWallView
      snapshot={poll.data}
      loading={poll.loading}
      refreshing={poll.loading && poll.data !== null}
      autoRefresh={autoRefresh}
      fullscreen={fullscreen}
      windowDays={windowDays}
      traceState={traceState}
      onToggleAutoRefresh={() => setAutoRefresh((v) => !v)}
      onRefresh={() => poll.refresh()}
      onToggleFullscreen={handleToggleFullscreen}
      onWindowDaysChange={setWindowDays}
      onTraceQueryChange={(val) => setTraceState((s) => ({ ...s, query: val }))}
      onTraceSubmit={() => void handleTraceSubmit()}
      onNavigate={handleNavigate}
      onOpenTraceDetail={handleOpenTraceDetail}
    />
  )
}
