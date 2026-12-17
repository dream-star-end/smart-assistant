import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { StatusWallView } from './StatusWallView'
import {
  buildSubsystemCards,
  computeOverallVerdict,
  translateEvalMetricToPlain,
  translateTraceStagesToPlain,
} from './statusWallMapper'
import type { StatusWallSnapshot, StatusWallTraceState } from './types'

vi.mock('../../components', async () => {
  const actual = await vi.importActual<typeof import('../../components')>('../../components')
  return {
    ...actual,
    useChart: vi.fn(),
  }
})

afterEach(cleanup)

function makeHealthySnapshot(): StatusWallSnapshot {
  return {
    fetchedAt: '2026-12-17T09:15:00.000Z',
    opsOverview: {
      slo: {
        source: 'durable',
        windows: {
          last_15m: { success: 20, failure: 0, affected_users: 2, latency_ms: { p50: 1200, p95: 3200 } },
          last_1h: { success: 98, failure: 1, affected_users: 5, latency_ms: { p50: 1400, p95: 4100 } },
          last_24h: { success: 1200, failure: 5, affected_users: 18, latency_ms: { p50: 1500, p95: 4800 } },
        },
      },
      current_actions: {
        firing_alerts: [],
        open_incidents: [],
        stale_alerts: [],
        recovered_alerts: [],
      },
    },
    diagnostics: {
      server: { uptime_sec: 172_800, version: { commit: 'ebc44269' } },
      db: { pool_total: 10, pool_idle: 8, pool_waiting: 0, pg_version: 'PostgreSQL 16.2' },
    },
    dau: { active_users: 18, returning_users: 15, new_users: 3, paying_users: 6 },
    reqSeries: [
      { hour: '2026-12-17T08:00:00Z', success: 52, error: 0, total: 52, users: 8, tokens: '120000' },
      { hour: '2026-12-17T09:00:00Z', success: 64, error: 1, total: 65, users: 10, tokens: '150000' },
    ],
    pool: {
      total: 12,
      active: 12,
      cooldown: 0,
      disabled: 0,
      banned: 0,
      avg_health: 99,
      today_requests: 640,
      today_success_rate: 0.996,
    },
    hosts: {
      used: 6,
      capacity: 30,
      per_host: [{ uuid: 'h1', name: 'v3-dev-sg', active: 6, max: 30, status: 'online' }],
    },
    alertsSummary: {
      rules: { firing: 0, normal: 14, recent_firing: [] },
      outbox: { pending: 0, failed: 0, sent_24h: 0, oldest_pending_age_sec: 0 },
      events_24h_by_severity: { critical: 0, warning: 0, info: 0 },
    },
    systemEval: {
      schemaVersion: 1,
      generatedAt: '2026-12-17T09:15:00.000Z',
      windowDays: 7,
      baselineManifest: {
        commitSha: 'ebc44269a850',
        capturedAt: '2026-12-17T00:00:00.000Z',
        registryVersion: 'v6.2',
        metricCount: 12,
      },
      summary: {
        measuredCount: 10,
        b0PendingCount: 2,
        warnCount: 0,
        breachCount: 0,
        turnCountWindow: 1205,
        autoRecoveryRatePct: 100,
        otherReasonCount: 0,
        blankViewportCount: 0,
        wsDetachedAbandonedCount: 0,
      },
      metrics: [
        {
          id: 'turn_ttft_p95',
          category: 'os_perf',
          name: 'TTFT P95',
          unit: 'ms',
          governanceTier: 'trend_guardrail',
          direction: 'lower_is_better',
          baselineStatus: 'measured',
          baselineValue: 2200,
          currentValue: 1450,
          deltaPct: -34.1,
          sampleCount: 1205,
          targetLabel: '<= 2500ms',
          remediation: '保持首字流畅',
          status: 'ok',
        },
      ],
      gateHealth: {
        totalHardLimitsBaseline: 1186,
        gateRulesCount: 10,
        hardGateCount: 6,
        trendGuardrailCount: 3,
        pureTelemetryCount: 1,
        sunsetRuleDays: 90,
      },
      limitHitsTop: [],
      dataHealth: {
        traceLinkedPct: 99.2,
        unknownErrorPct: 0,
        explicitModelVerifiedPct: 100,
        notes: [],
      },
    },
    rsiCockpit: {
      schemaVersion: 1,
      generatedAt: '2026-12-17T09:15:00.000Z',
      windowDays: 7,
      commitSha: 'ebc44269a850',
      health: {
        status: 'healthy',
        totalFrictionEvents: 2,
        failedOrAbandonedCount: 0,
        autoRecoveryRatePct: 100,
        evalQueueCount: 0,
        degraded: false,
        notes: [],
      },
      examGuard: {
        enforced: true,
        status: 'armed',
        ruleCount: 5,
        a0TouchCount: 0,
        prodIsolated: true,
        rules: [],
      },
      evalQueue: [],
      pareto: {
        source: 'harbor_artifacts',
        frontier: [],
        dominated: [],
        disqualified: [],
        recommendedId: null,
      },
      tunableKnobs: [],
      eventBus: {
        stats: {
          publishedCount: 42,
          deliveredCount: 42,
          deadLetterCount: 0,
          subscriberCount: 4,
          historySize: 42,
        },
        recentActionTriggers: [],
      },
      harborHistory: {
        totalRecorded: 3,
        latest: {
          runId: 'harbor-c058e431b199',
          executedAt: '2026-12-17T08:59:41.783Z',
          dryRun: false,
          artifactDigest: 'sha256:abc',
          persisted: true,
          deduplicated: false,
          artifactBytes: 5660,
          evalCaseCount: 0,
          evalSuiteHash: 'e3b0c442',
          candidateCount: 0,
          frontierCount: 0,
          dominatedCount: 0,
          disqualifiedCount: 0,
          recommendedId: null,
          tamperViolationCount: 0,
          tunableKnobCount: 10,
          degraded: false,
        },
        recentRuns: [
          {
            runId: 'harbor-c058e431b199',
            executedAt: '2026-12-17T08:59:41.783Z',
            dryRun: false,
            artifactDigest: 'sha256:abc',
            persisted: true,
            deduplicated: false,
            artifactBytes: 5660,
            evalCaseCount: 0,
            evalSuiteHash: 'e3b0c442',
            candidateCount: 0,
            frontierCount: 0,
            dominatedCount: 0,
            disqualifiedCount: 0,
            recommendedId: null,
            tamperViolationCount: 0,
            tunableKnobCount: 10,
            degraded: false,
          },
        ],
      },
    },
    sourceStatus: { total: 9, ok: 9, failedNames: [] },
  }
}

const emptyTrace: StatusWallTraceState = {
  query: '',
  loading: false,
  error: null,
  result: null,
}

describe('StatusWallView 平台实时大屏', () => {
  test('全绿健康态：展示定心结论、6 大核心体征、白话体检指标、Harbor 定时运行中与 0 告警', () => {
    const onNavigate = vi.fn()
    render(
      <StatusWallView
        snapshot={makeHealthySnapshot()}
        loading={false}
        refreshing={false}
        autoRefresh={true}
        fullscreen={false}
        windowDays={7}
        traceState={emptyTrace}
        onToggleAutoRefresh={vi.fn()}
        onRefresh={vi.fn()}
        onToggleFullscreen={vi.fn()}
        onWindowDaysChange={vi.fn()}
        onTraceQueryChange={vi.fn()}
        onTraceSubmit={vi.fn()}
        onNavigate={onNavigate}
        onOpenTraceDetail={vi.fn()}
      />,
    )

    expect(screen.getByText('全平台运转良好 · 可以放心')).toBeInTheDocument()
    expect(screen.getByText('AI 开口响应速度')).toBeInTheDocument()
    expect(screen.getAllByText('定时运行中').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('当前 0 条活跃告警、0 个未关闭故障，平台运行平稳')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /完整评估/ }))
    expect(onNavigate).toHaveBeenCalledWith('systemEval')
  })

  test('异常态：高亮告警/冷却提醒并可一键跳转排查，全屏状态正确标注', () => {
    const snap = makeHealthySnapshot()
    snap.opsOverview!.current_actions!.firing_alerts = [{ rule_id: 'high_error_rate' }]
    snap.pool!.cooldown = 2
    const onNavigate = vi.fn()

    render(
      <StatusWallView
        snapshot={snap}
        loading={false}
        refreshing={false}
        autoRefresh={false}
        fullscreen={true}
        windowDays={30}
        traceState={emptyTrace}
        onToggleAutoRefresh={vi.fn()}
        onRefresh={vi.fn()}
        onToggleFullscreen={vi.fn()}
        onWindowDaysChange={vi.fn()}
        onTraceQueryChange={vi.fn()}
        onTraceSubmit={vi.fn()}
        onNavigate={onNavigate}
        onOpenTraceDetail={vi.fn()}
      />,
    )

    expect(screen.getByTestId('admin-status-wall')).toHaveAttribute('data-fullscreen', '1')
    const alertPill = screen.getByRole('button', { name: /1 条实时告警触发中/ })
    fireEvent.click(alertPill)
    expect(onNavigate).toHaveBeenCalledWith('alerts')
    expect(screen.getByRole('button', { name: /2 个模型账号暂时冷却/ })).toBeInTheDocument()
  })

  test('内嵌单次对话耗时秒查：将 6 个阶段翻译为白话并支持深链跳完整瀑布页', () => {
    const onOpenTraceDetail = vi.fn()
    const traceState: StatusWallTraceState = {
      query: 'tr_20261217_demo0001',
      loading: false,
      error: null,
      result: {
        trace: {
          trace_id: 'tr_20261217_demo0001',
          user_id: '3',
          username: 'admin',
          session_key: 'agent:main:webchat:dm:test',
          agent_id: 'main',
          model: 'gemini-4-neon',
          created_at: '2026-12-17T09:10:00.000Z',
        },
        waterfall: {
          schemaVersion: 1,
          traceId: 'tr_20261217_demo0001',
          anchorStartAt: '2026-12-17T09:10:00.000Z',
          anchorEndAt: '2026-12-17T09:10:03.500Z',
          totalDurationMs: 3500,
          measuredStageCount: 4,
          missingStageCount: 2,
          stages: [
            {
              key: 'queue',
              label: 'Queue',
              offsetMs: 0,
              durationMs: 120,
              status: 'ok',
              startedAt: null,
              endedAt: null,
              source: 'dispatch',
              detail: null,
            },
            {
              key: 'first_visible',
              label: 'First Visible',
              offsetMs: 120,
              durationMs: 880,
              status: 'ok',
              startedAt: null,
              endedAt: null,
              source: 'tape',
              detail: null,
            },
          ],
          metadata: {
            dispatchId: null,
            requestId: null,
            billingRequestId: null,
            sessionId: null,
            attemptNo: null,
            dispatchStatus: null,
            dispatchOutcome: null,
            failureCode: null,
            conflictReason: null,
            resolution: null,
            clientNotified: null,
            firstVisibleKind: null,
            runtimeToolCalls: null,
            runtimeTotalMs: null,
            upstreamCalls: null,
            upstreamTtftMs: null,
            upstreamStreamMs: null,
            upstreamOutcome: null,
            materializationStatus: null,
            controlPlaneRelease: null,
            controlPlaneCommit: null,
            runtimeRelease: null,
            runtimeSourceCommit: null,
            runtimeBootHash: null,
            bundleRev: null,
            clientBuild: null,
          },
          tags: [],
          gaps: [],
          sources: [],
        },
      },
    }

    render(
      <StatusWallView
        snapshot={makeHealthySnapshot()}
        loading={false}
        refreshing={false}
        autoRefresh={true}
        fullscreen={false}
        windowDays={7}
        traceState={traceState}
        onToggleAutoRefresh={vi.fn()}
        onRefresh={vi.fn()}
        onToggleFullscreen={vi.fn()}
        onWindowDaysChange={vi.fn()}
        onTraceQueryChange={vi.fn()}
        onTraceSubmit={vi.fn()}
        onNavigate={vi.fn()}
        onOpenTraceDetail={onOpenTraceDetail}
      />,
    )

    expect(screen.getByText('排队等待')).toBeInTheDocument()
    expect(screen.getByText('吐出首字')).toBeInTheDocument()
    expect(screen.getByText(/总耗时 3\.5 秒/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /完整瀑布/ }))
    expect(onOpenTraceDetail).toHaveBeenCalledWith('tr_20261217_demo0001')
  })

  test('纯映射函数健壮性：部分数据源缺失不崩溃且输出准确白话', () => {
    const verdict = computeOverallVerdict(null)
    expect(verdict.tone).toBe('neutral')
    expect(buildSubsystemCards(null)).toHaveLength(6)
    const translated = translateEvalMetricToPlain({
      id: 'turn_failure_rate',
      category: 'reliability',
      name: 'Failure Rate',
      unit: '%',
      governanceTier: 'hard_gate',
      direction: 'lower_is_better',
      baselineStatus: 'measured',
      baselineValue: 2,
      currentValue: 0.4,
      deltaPct: -80,
      sampleCount: 500,
      targetLabel: '< 1%',
      remediation: '保持低失败率',
      status: 'ok',
    })
    expect(translated.plainName).toBe('对话出错比例')
    expect(translated.currentText).toBe('0.4%')
    expect(translateTraceStagesToPlain([], null)).toEqual([])
  })
})
