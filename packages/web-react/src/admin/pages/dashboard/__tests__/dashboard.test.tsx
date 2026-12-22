import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { ToastProvider, TooltipProvider } from '../../../../components/ui'

// 镜像 admin/main.tsx 的根 Provider 树（TimeAgo 依赖 TooltipProvider）。
function renderPage(node: ReactNode) {
  return render(
    <ToastProvider>
      <TooltipProvider>{node}</TooltipProvider>
    </ToastProvider>,
  )
}

// chart.js 走 canvas，jsdom 无 2d context —— 用轻量桩替掉，避免 useChart 抛错。
vi.mock('chart.js/auto', () => ({
  default: class {
    destroy() {}
  },
}))

// 数据层：按 path 返回 fixture（相对本测试文件解析到同一 src/admin/lib/adminApi 模块）。
vi.mock('../../../lib/adminApi', () => ({
  ApiError: class ApiError extends Error {},
  adminGet: vi.fn(),
  adminSend: vi.fn(),
  adminText: vi.fn(),
}))

import { adminGet } from '../../../lib/adminApi'
import * as copilotLaunch from '../../../lib/adminCopilotLaunch'
import DashboardPage from '../index'

const days14 = (fn: (i: number) => Record<string, unknown>) =>
  Array.from({ length: 14 }, (_, i) => fn(i))

function installFixtures(overrides?: { healthyAll?: boolean }) {
  const healthyAll = overrides?.healthyAll ?? false
  ;(adminGet as unknown as ReturnType<typeof vi.fn>).mockImplementation((path: string) => {
    switch (path) {
      case '/stats/dau':
        return Promise.resolve({
          active_users: 120,
          new_users: 8,
          paying_users: 3,
          returning_users: 40,
        })
      case '/stats/revenue-by-day':
        return Promise.resolve({
          rows: days14((i) => ({
            day: `2026-06-${String(i + 1).padStart(2, '0')}`,
            paid_amount_cents: '12000',
            new_subscriptions: 2,
            orders_paid: 3,
          })),
        })
      case '/stats/signups-by-day':
        return Promise.resolve({
          rows: days14((i) => ({
            day: `2026-06-${String(i + 1).padStart(2, '0')}`,
            signups: 5,
            verified: 4,
          })),
        })
      case '/stats/request-series':
        return Promise.resolve({
          rows: Array.from({ length: 24 }, (_, i) => ({
            hour: `2026-07-10 ${String(i).padStart(2, '0')}:00`,
            success: 100,
            error: healthyAll ? 0 : 2,
            total: healthyAll ? 100 : 102,
            users: 30,
            tokens: '5000',
          })),
        })
      case '/stats/account-pool':
        return Promise.resolve({
          total: 10,
          active: healthyAll ? 10 : 8,
          cooldown: healthyAll ? 0 : 1,
          disabled: healthyAll ? 0 : 1,
          banned: 0,
          avg_health: 92,
          today_requests: 500,
          today_success_rate: 0.98,
        })
      case '/stats/hosts-utilization':
        return Promise.resolve({
          used: 12,
          capacity: 20,
          per_host: [
            { uuid: 'h1', name: 'host-1', active: 6, max: 10, status: 'active' },
            { uuid: 'h2', name: 'host-2', active: 6, max: 10, status: 'active' },
          ],
        })
      case '/stats/alert-events-7d':
        return Promise.resolve({
          rows: [{ day: '2026-07-09', event_type: 'billing.failed', count: 3 }],
        })
      case '/stats/alerts-summary':
        return Promise.resolve({
          rules: {
            firing: healthyAll ? 0 : 1,
            normal: healthyAll ? 10 : 9,
            recent_firing: healthyAll
              ? []
              : [{ rule_id: 'pg_idle_in_tx', fired_at: '2026-07-10T02:00:00.000Z' }],
          },
          outbox: { pending: 2, failed: 0, sent_24h: 5, oldest_pending_age_sec: 30 },
          events_24h_by_severity: { critical: 1, warning: 2, info: 4 },
        })
      case '/stats/lifetime':
        return Promise.resolve({
          total_users: 5000,
          total_paying_users: 300,
          total_revenue_cents: '1234500',
          total_orders_paid: 420,
          total_requests: '1500000',
          total_tokens: '9000000000',
          first_paid_at: '2026-01-01T00:00:00.000Z',
          days_in_operation: 190,
        })
      default:
        return Promise.reject(new Error(`unexpected path ${path}`))
    }
  })
}

beforeEach(() => {
  window.location.hash = ''
  installFixtures()
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

describe('DashboardPage', () => {
  test('首屏展示今日系统状态白话结论、高频快捷操作、核心 KPI，且展开高级明细后可见历史累计台账', async () => {
    renderPage(<DashboardPage />)
    // 首屏结论横幅：1 条告警 + 1 个冷却账号 = 2 项事项建议处理
    expect(await screen.findByText('当前有 2 项事项建议处理')).toBeTruthy()
    expect(screen.getByRole('button', { name: '1 条告警待确认 → 去处理' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '1 个模型账号冷却中 → 去恢复' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '一键请 AI 运维专家巡检' })).toBeTruthy()

    // 高频快捷操作 4 卡
    expect(screen.getByRole('button', { name: /查找用户 \/ 调整余额/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /模型上架与价格/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /订阅账号与冷却恢复/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /群发或定向站内信/ })).toBeTruthy()

    // 每日 KPI
    expect(screen.getByText('活跃用户 DAU')).toBeTruthy()
    expect(screen.getByText('120')).toBeTruthy()
    expect(screen.getByText('7 天营收')).toBeTruthy()
    expect(screen.getByText('8 / 10')).toBeTruthy()

    // 告警摘要
    expect(screen.getByText('告警摘要')).toBeTruthy()
    expect(await screen.findByText('触发中规则')).toBeTruthy()
    expect(screen.getByText('pg_idle_in_tx')).toBeTruthy()
    expect(screen.getByText('待发 / 失败').closest('.grid')).toHaveClass(
      'grid-cols-1',
      'sm:grid-cols-3',
    )

    // 默认折叠累计运营台账，保持首屏清爽
    expect(screen.queryByText('累计用户')).toBeNull()

    // 展开高级明细后历史累计卡片与二级图表完整可见，且已去数据库列名黑话
    fireEvent.click(screen.getByRole('button', { name: /累计运营台账与资源水位明细/ }))
    expect(await screen.findByText('累计用户')).toBeTruthy()
    expect(screen.getByText('5,000')).toBeTruthy()
    expect(screen.getByText('累计对话请求')).toBeTruthy()
    expect(screen.getByText('累计消耗 Token')).toBeTruthy()
    expect(screen.getByText('每日新注册')).toBeTruthy()
    expect(screen.getByText('虚机水位')).toBeTruthy()
    expect(screen.queryByText('usage_records')).toBeNull()
    expect(screen.queryByText('in+out+cache')).toBeNull()
  })

  test('全部指标健康时展示绿色安心态白话结论，并支持一键唤起 AI 运维专家', async () => {
    installFixtures({ healthyAll: true })
    const launchSpy = vi.spyOn(copilotLaunch, 'launchAdminOpsExpert').mockImplementation(() => {})
    renderPage(<DashboardPage />)
    expect(
      await screen.findByText('系统运行平稳 · 对话服务、模型账号池与主机容量一切正常'),
    ).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '一键请 AI 运维专家巡检' }))
    expect(launchSpy).toHaveBeenCalledTimes(1)
    expect(launchSpy.mock.calls[0]?.[0]).toContain('admin-ops')
  })

  test('点击快捷操作、待办胶囊与 KPI 卡可直达对应页面深链', async () => {
    renderPage(<DashboardPage />)
    fireEvent.click(await screen.findByRole('button', { name: /查找用户 \/ 调整余额/ }))
    expect(window.location.hash).toBe('#tab=users')

    fireEvent.click(screen.getByRole('button', { name: '查看充值订单' }))
    expect(window.location.hash).toBe('#tab=orders')

    fireEvent.click(screen.getByRole('button', { name: '查看请求成功率' }))
    expect(window.location.hash).toBe('#tab=health')

    fireEvent.click(screen.getByRole('button', { name: '查看服务池' }))
    expect(window.location.hash).toBe('#tab=pools')

    fireEvent.click(screen.getByRole('button', { name: '查看主机' }))
    expect(window.location.hash).toBe('#tab=hosts')

    fireEvent.click(screen.getByRole('button', { name: '打开告警中心' }))
    expect(window.location.hash).toBe('#tab=alerts')
  })

  test('核心经营与运行态势分组清晰，且全 0 营收时展示干净空态提示', async () => {
    const baseImpl = vi.mocked(adminGet).getMockImplementation()!
    vi.mocked(adminGet).mockImplementation(((path: string, params?: Record<string, string | number | boolean | null | undefined>) => {
      if (path === '/stats/revenue-by-day') {
        return Promise.resolve({
          rows: days14((i) => ({
            day: `2026-06-${String(i + 1).padStart(2, '0')}`,
            paid_amount_cents: '0',
            new_subscriptions: 0,
            orders_paid: 0,
          })),
        })
      }
      return baseImpl(path, params)
    }) as typeof adminGet)
    renderPage(<DashboardPage />)
    expect(await screen.findByText('核心经营')).toBeTruthy()
    expect(screen.getByText('运行态势')).toBeTruthy()
    expect(await screen.findByText('近 14 天暂无付费订单或新订阅')).toBeTruthy()
  })
})
