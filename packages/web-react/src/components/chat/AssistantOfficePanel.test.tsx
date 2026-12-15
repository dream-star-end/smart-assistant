import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { createMemoryAuthSession } from '../../lib/authSession'
import { AssistantHistory } from './AssistantHistory'
import AssistantOfficePanel from './AssistantOfficePanel'
import { AssistantStatusCapsule } from './AssistantStatusCapsule'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })
const auth = () => createMemoryAuthSession(() => {}, 'token')
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
const base = {
  ok: true, board: 'available', watching: true, scheduler: 'available', duties: [],
  checkedAt: Date.now(), nextCheckAt: Date.now() + 300000, projects: [], focus: [],
  counts: { ready: 1, running: 2, waiting_human: 3, blocked: 4, held: 0 },
}

it('idle authenticated assistant keeps its controls reachable without opening a new session', async () => {
  const fetcher = vi.fn(async () => Response.json(base))
  vi.stubGlobal('fetch', fetcher)
  render(<AssistantStatusCapsule auth={auth()} items={[]} runningCount={0} needsUserCount={0}
    health="ok" unreadCompletedCount={0} onView={vi.fn()} cancelWorker={vi.fn()} refresh={vi.fn()} />)
  fireEvent.click(screen.getByText('助理事务'))
  fireEvent.click(await screen.findByText('全天候托管'))
  expect(await screen.findByText(/3 待验收/)).toBeVisible()
  expect(fetcher).toHaveBeenCalledTimes(1)
})

it('only explicitly confirmed duties run; pause-all does not issue a normal schedule mutation', async () => {
  const mutations: object[] = []
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe('/api/assistant/office')
    if (init.method !== 'PUT') return Response.json(base)
    const body = JSON.parse(String(init.body))
    mutations.push(body)
    return Response.json({ ...base, watching: body.action !== 'pauseAll',
      duties: [{ id: 'duty-a', goal: '核实交付', schedule: '0 9 * * *', enabled: body.action !== 'pauseAll' }] })
  })
  vi.stubGlobal('fetch', fetcher)
  render(<AssistantOfficePanel auth={auth()} />)
  fireEvent.click(screen.getByText('全天候托管'))
  fireEvent.click(await screen.findByText('新增职责'))
  expect(screen.getByText('确认开启')).toBeDisabled()
  fireEvent.change(screen.getByLabelText('长期职责'), { target: { value: '核实交付' } })
  expect(mutations).toEqual([])
  click('确认开启')
  expect(await screen.findByText('暂停职责')).toBeVisible()
  expect(mutations).toEqual([{ action: 'create', goal: '核实交付', hours: 24 }])
  click('暂停全部托管')
  expect(await screen.findByText('恢复职责')).toBeVisible()
  expect(screen.getByText('巡查已暂停')).toBeVisible()
  expect(mutations[1]).toEqual({ action: 'pauseAll' })
})

it('finds a read report beyond the first page and requests the full text on demand', async () => {
  const full = '原始证据'.repeat(101)
  const fetcher = vi.fn(async (url: string) => {
    if (url.endsWith('history=1')) return Response.json({ items: [{ id: 'new', title: '新回报' }], nextBeforeId: 9 })
    if (url.endsWith('beforeId=9')) return Response.json({ items: [
      { id: 'old', title: '旧回报', jobId: 'old', resultSummary: '原始证据', hasFullResult: true },
    ] })
    if (url.endsWith('jobId=old')) return Response.json({ items: [{ jobId: 'old', resultSummary: full }] })
    throw new Error(url)
  })
  vi.stubGlobal('fetch', fetcher)
  render(<AssistantHistory auth={auth()} />)
  click('查看历史回报')
  fireEvent.click(await screen.findByText('更早的回报'))
  fireEvent.click(await screen.findByText('旧回报'))
  expect(await screen.findByText(full)).toBeVisible()
})
