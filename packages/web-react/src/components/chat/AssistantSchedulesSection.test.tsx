import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemoryAuthSession } from '../../lib/authSession'
import { AssistantSchedulesSection } from './AssistantSchedulesSection'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const item = {
  id: 'morning',
  label: '早间简报',
  schedule: '30 8 * * 1-5',
  enabled: true,
  oneshot: false,
  isOriginSession: true,
  lastRunAt: Date.UTC(2026, 11, 14, 0, 30),
  nextRunAt: Date.UTC(2026, 11, 15, 0, 30),
  lastStatus: 'error',
}

const toggle = () => fireEvent.click(screen.getByTestId('assistant-schedules-toggle'))
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }))

describe('助理提醒日程', () => {
  it('只改工作日时分，采用保存后返回的下次时间；删除必须二次确认', async () => {
    const updated = { ...item, schedule: '45 11 * * 1-5', nextRunAt: Date.UTC(2026, 11, 15, 3, 45) }
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') return Response.json({ ok: true, item: updated })
      if (init?.method === 'DELETE') return Response.json({ ok: true, deletedId: item.id })
      return Response.json({ ok: true, items: [item] })
    })
    vi.stubGlobal('fetch', fetcher)
    render(<AssistantSchedulesSection auth={createMemoryAuthSession(() => {}, 'token')} />)
    toggle()
    const row = await screen.findByTestId('assistant-schedule-row-morning')
    expect(row).toHaveTextContent(/上次：.*08:30.*失败/)
    expect(row).toHaveTextContent(/下次：.*08:30/)
    expect(row).toHaveTextContent('去向：原对话')
    press('改时间')
    const input = within(row).getByLabelText('提醒时间（北京时间）')
    expect(input).toHaveValue('08:30')
    fireEvent.change(input, { target: { value: '11:45' } })
    press('保存时间')
    expect(await screen.findByText('工作日 11:45')).toBeVisible()
    expect(row).toHaveTextContent(/下次：.*11:45/)
    expect(fetcher).toHaveBeenLastCalledWith(
      '/api/assistant/schedules/morning',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ schedule: updated.schedule }),
      }),
    )
    press('删除')
    expect(screen.getByText('删除后无法恢复')).toBeVisible()
    press('取消')
    expect(row).toBeVisible()
    press('删除')
    expect(fetcher).toHaveBeenCalledTimes(2)
    press('确认删除')
    expect(await screen.findByTestId('assistant-schedules-empty')).toBeVisible()
    expect(fetcher).toHaveBeenLastCalledWith(
      '/api/assistant/schedules/morning',
      expect.objectContaining({ method: 'DELETE' }),
    )
  })

  it('一次性保留日期并按北京时间保存，拒绝过去时刻；失败保留输入便于重试', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.UTC(2026, 11, 14))
    const once = { ...item, oneshot: true, isOriginSession: false, schedule: '30 8 15 12 *' }
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === 'PATCH'
        ? new Response('{}', { status: 500 })
        : Response.json({ ok: true, items: [once] }),
    )
    vi.stubGlobal('fetch', fetcher)
    render(<AssistantSchedulesSection auth={createMemoryAuthSession(() => {}, 'token')} />)
    await act(async () => {
      toggle()
    })
    expect(screen.getByText('去向：独立后台会话')).toBeVisible()
    press('改时间')
    const input = screen.getByLabelText('提醒时间（北京时间）')
    expect(input).toHaveValue('2026-12-15T08:30')
    fireEvent.change(input, { target: { value: '2026-12-14T07:59' } })
    press('保存时间')
    expect(screen.getByRole('alert')).toHaveTextContent('该时间已过去')
    expect(fetcher).toHaveBeenCalledTimes(1)
    fireEvent.change(input, { target: { value: '2026-12-18T00:20' } })
    await act(async () => {
      press('保存时间')
    })
    expect(fetcher).toHaveBeenLastCalledWith(
      '/api/assistant/schedules/morning',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ schedule: '20 0 18 12 *' }),
      }),
    )
    expect(screen.getByTestId('assistant-schedules-error')).toHaveTextContent('未能修改提醒时间')
    expect(input).toHaveValue('2026-12-18T00:20')
    expect(screen.getByText('12月15日 08:30')).toBeVisible()
  })

  it('写入中重开等待服务端新状态；切换同 epoch 的独立账号不复用旧日程', async () => {
    let finishWrite!: (res: Response) => void
    const fetcher = vi.fn(async () => Response.json({ ok: true, items: [item] }))
    vi.stubGlobal('fetch', fetcher)
    const { rerender } = render(
      <AssistantSchedulesSection auth={createMemoryAuthSession(() => {}, 'first')} />,
    )
    toggle()
    expect(await screen.findByText('早间简报')).toBeVisible()
    fetcher.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finishWrite = resolve
        }),
    )
    press('暂停')
    toggle()
    toggle()
    expect(screen.getByText('正在读取提醒与简报…')).toBeVisible()
    expect(fetcher).toHaveBeenCalledTimes(2)
    const paused = { ...item, enabled: false }
    fetcher.mockResolvedValueOnce(
      Response.json({ ok: true, items: [{ ...paused, label: '新简报' }] }),
    )
    await act(async () => finishWrite(Response.json({ ok: true, item: paused })))
    expect(screen.getByText('新简报')).toBeVisible()
    expect(screen.getByText('下次：已暂停')).toBeVisible()
    rerender(<AssistantSchedulesSection auth={createMemoryAuthSession(() => {}, 'second')} />)
    expect(screen.queryByText('新简报')).toBeNull()
    fetcher.mockResolvedValueOnce(Response.json({ ok: true, items: [] }))
    toggle()
    expect(await screen.findByTestId('assistant-schedules-empty')).toBeVisible()
  })

  it('折叠重开重新读取；迟到旧结果不覆盖新列表，确认态不跨开合', async () => {
    let finishOld!: (res: Response) => void
    const fetcher = vi.fn(async () =>
      Response.json({ ok: true, items: [{ ...item, enabled: false }] }),
    )
    fetcher.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finishOld = resolve
        }),
    )
    vi.stubGlobal('fetch', fetcher)
    render(<AssistantSchedulesSection auth={createMemoryAuthSession(() => {}, 'token')} />)
    toggle()
    toggle()
    toggle()
    const row = await screen.findByTestId('assistant-schedule-row-morning')
    await act(async () => finishOld(Response.json({ ok: true, items: [] })))
    expect(row).toHaveTextContent('下次：已暂停')
    press('删除')
    toggle()
    fetcher.mockResolvedValueOnce(
      Response.json({ ok: true, items: [{ ...item, label: '午间简报' }] }),
    )
    toggle()
    expect(await screen.findByText('午间简报')).toBeVisible()
    expect(screen.queryByText('确认删除')).toBeNull()
  })
})
