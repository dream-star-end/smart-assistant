import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

vi.mock('../../../lib/adminApi', () => ({
  adminGet: vi.fn(),
  adminText: vi.fn(),
  ApiError: class ApiError extends Error {
    status?: number
  },
}))
vi.mock('chart.js/auto', () => ({
  default: class {
    destroy() {}
  },
}))

import { adminGet, adminText } from '../../../lib/adminApi'
import LedgerPage from '../index'

const row = {
  id: '9001',
  user_id: '1001',
  delta: '1500',
  balance_after: '3000',
  reason: 'topup',
  channel: 'web',
  model: null,
  memo: '测试备注',
  created_at: '2026-07-01T10:00:00Z',
}

beforeEach(() => {
  window.location.hash = ''
  vi.mocked(adminGet).mockResolvedValue({ rows: [row], next_before: null })
  vi.mocked(adminText).mockResolvedValue('id,delta\n9001,1500\n')
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('LedgerPage', () => {
  test('首载渲染 KPI + 流水行，甜甜圈默认折叠，用户列支持深链跳转', async () => {
    render(<LedgerPage />)
    expect(await screen.findByText('测试备注')).toBeTruthy()
    // reason 标签与快捷胶囊（中文表头）
    expect(screen.getAllByText('充值').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('变动积分')).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: '来源与用量' })).toBeTruthy()
    expect(screen.queryByText('消费占比（%）')).toBeNull()
    // KPI 标签
    expect(screen.getByText('总入账')).toBeTruthy()
    expect(screen.getByText('+1,500')).toBeTruthy()
    expect(screen.queryByText(/¥/)).toBeNull()
    expect(vi.mocked(adminGet)).toHaveBeenCalledWith(
      '/ledger',
      expect.objectContaining({ limit: 50 }),
    )

    fireEvent.click(screen.getByRole('button', { name: '#1001' }))
    expect(window.location.hash).toBe('#tab=users&q=1001')
  })

  test('快捷原因胶囊与时间预设即时触发查询', async () => {
    render(<LedgerPage />)
    await screen.findByText('测试备注')
    fireEvent.click(screen.getByRole('button', { name: '管理员调整' }))
    await waitFor(() => {
      expect(vi.mocked(adminGet)).toHaveBeenCalledWith(
        '/ledger',
        expect.objectContaining({ reason: 'admin_adjust' }),
      )
    })
    fireEvent.click(screen.getByRole('button', { name: '近 7 天' }))
    await waitFor(() => {
      const lastCall = vi.mocked(adminGet).mock.calls.at(-1)?.[1] as Record<string, unknown>
      expect(typeof lastCall?.from).toBe('string')
      expect(String(lastCall?.from).length).toBeGreaterThan(0)
    })
  })

  test('user_id 过滤 → 查询按正确参数重拉', async () => {
    render(<LedgerPage />)
    await screen.findByText('测试备注')
    fireEvent.change(screen.getByPlaceholderText('用户编号'), { target: { value: '1001' } })
    fireEvent.click(screen.getByRole('button', { name: '查询' }))
    await waitFor(() => {
      expect(vi.mocked(adminGet)).toHaveBeenCalledWith(
        '/ledger',
        expect.objectContaining({ user_id: '1001' }),
      )
    })
  })

  test('导出 CSV 调用 /ledger.csv 端点', async () => {
    // jsdom 无 createObjectURL / anchor.click —— 桩掉,只验证端点被调用。
    window.location.hash =
      '#tab=ledger&user=42&scope=spend&reason=chat&source=delegate&bucket=wallet'
    const origCreate = URL.createObjectURL
    const origRevoke = URL.revokeObjectURL
    URL.createObjectURL = vi.fn(() => 'blob:x')
    URL.revokeObjectURL = vi.fn()
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    render(<LedgerPage />)
    await screen.findByText('测试备注')
    fireEvent.click(screen.getByRole('button', { name: '导出 CSV' }))
    await waitFor(() => {
      expect(vi.mocked(adminText)).toHaveBeenCalledWith(
        '/ledger.csv',
        expect.objectContaining({
          user_id: '42',
          scope: 'spend',
          reason: 'chat',
          source: 'delegate',
          bucket: 'wallet',
        }),
      )
    })

    clickSpy.mockRestore()
    URL.createObjectURL = origCreate
    URL.revokeObjectURL = origRevoke
  })

  test('消费按本账户扣减精确汇总，详情能还原用量并查同一业务分摊及退款', async () => {
    window.location.hash = '#tab=ledger&user=1001&bucket=period'
    vi.mocked(adminGet).mockResolvedValue({
      rows: [
        {
          ...row,
          id: '9030',
          delta: '-9007199254740993',
          reason: 'flow_media',
          is_spend: true,
          source_label: 'Google Flow · 视频',
          bucket: 'period',
          model: 'video-model',
          duration_sec: '6',
          flow_credits: '18',
          ref_type: 'flow_media_job',
          ref_id: 'flow-a',
        },
        { ...row, id: '9029', delta: '-100', reason: 'subscription_expire', is_spend: false },
        { ...row, id: '9028', delta: '5', reason: 'refund', is_spend: false },
      ],
      next_before: null,
    })
    render(<LedgerPage />)
    const source = await screen.findByText('Google Flow · 视频')
    expect(screen.getByText('9,007,199,254,740,993')).toBeTruthy()
    expect(screen.getByText('9,007,199,254,741,093')).toBeTruthy()
    expect(screen.getByText(/6 秒/)).toBeTruthy()
    fireEvent.click(source)
    const modal = await screen.findByRole('dialog')
    expect(modal.textContent).toContain('18 Flow credits')
    expect(modal.textContent).toContain('flow-a')
    expect(modal.textContent).toContain('个人套餐')
    fireEvent.click(screen.getByRole('button', { name: '查看关联流水' }))
    await waitFor(() =>
      expect(vi.mocked(adminGet)).toHaveBeenLastCalledWith(
        '/ledger',
        expect.objectContaining({
          user_id: '1001',
          ref_type: 'flow_media_job',
          ref_id: 'flow-a',
          bucket: '',
          scope: '',
        }),
      ),
    )
  })

  test('翻页中的旧用户响应不能污染新的消费筛选结果', async () => {
    let finish!: (value: unknown) => void
    vi.mocked(adminGet)
      .mockResolvedValueOnce({ rows: [row], next_before: '9001' })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve
          }),
      )
      .mockResolvedValue({ rows: [{ ...row, id: '9020', memo: '新结果' }], next_before: null })
    render(<LedgerPage />)
    fireEvent.click(await screen.findByRole('button', { name: '加载更多' }))
    fireEvent.change(screen.getByPlaceholderText('用户编号'), { target: { value: '99' } })
    fireEvent.click(screen.getByRole('button', { name: '只看消费' }))
    await screen.findByText('新结果')
    expect(vi.mocked(adminGet)).toHaveBeenLastCalledWith(
      '/ledger',
      expect.objectContaining({ scope: 'spend', user_id: '99' }),
    )
    await act(async () => {
      finish({ rows: [{ ...row, memo: '旧用户' }], next_before: null })
    })
    expect(screen.queryByText('旧用户')).toBeNull()
  })
})
