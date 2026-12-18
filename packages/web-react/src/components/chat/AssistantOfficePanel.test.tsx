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
  const fetcher = vi.fn(async (url: string) => url === '/api/assistant/office'
    ? Response.json(base) : Response.json({ ok: true, items: [] }))
  vi.stubGlobal('fetch', fetcher)
  render(<AssistantStatusCapsule auth={auth()} items={[]} runningCount={0} needsUserCount={0}
    health="ok" unreadCompletedCount={0} onView={vi.fn()} cancelWorker={vi.fn()} refresh={vi.fn()} />)
  fireEvent.click(screen.getByText('助理事务'))
  const office = await screen.findByText('全天候托管')
  const requests = () => fetcher.mock.calls.filter(([url]) => url === '/api/assistant/office')
  expect(requests()).toHaveLength(0)
  fireEvent.click(office)
  expect(await screen.findByText(/3 待验收/)).toBeVisible()
  expect(requests()).toHaveLength(1)
  expect(fetcher.mock.calls.every(([url]) => !url.includes("/sessions"))).toBe(true)
})

it('groups old missing receipts behind one explanation without acknowledging them', async () => {
  const receipts = ['旧回执一', '旧回执二'].map(label => ({
    key: label, label, detail: '未重发', historical: true, issue: true, at: Date.now(),
  }))
  const writes: unknown[] = []
  vi.stubGlobal('fetch', vi.fn(async (_: string, init: RequestInit) => {
    if (init.method === 'PUT') writes.push(init.body)
    return Response.json({ ...base, continuity: {
      lastSweep: Date.now(), recoveredAt: null, gapMs: 0, stale: 0, overdue: 0, waiting: 0,
      unresolved: 2, delivered: 0, receipts, routineModel: 'test', routing: [],
    } })
  }))
  render(<AssistantOfficePanel auth={auth()} />)
  fireEvent.click(screen.getByText('全天候托管'))
  const summary = await screen.findByText('历史操作缺少回执 · 未重复派发')
  expect(screen.getByText(/旧回执一/)).not.toBeVisible()
  fireEvent.click(summary)
  expect(screen.getByText(/旧回执二/)).toBeVisible()
  expect(writes).toEqual([])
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

it('suggestion only drafts; project monitor requires a project and confirmation; skip count is visible', async () => {
  const mutations: unknown[] = []
  const goal = '核对项目进展'
  vi.stubGlobal('fetch', vi.fn(async (_: string, init: RequestInit) => {
    if (init.method !== 'PUT') return Response.json({ ...base, follows: [], projects: [{ id: 'a', name: '甲' }],
      idea: { id: 'idea', goal, count: 3 } })
    mutations.push(JSON.parse(String(init.body)))
    return Response.json({ ...base, duties: [{ id: 'd', mode: 'changes', goal, enabled: true,
      schedule: '0 8 * * *', checks: { total: 4, skipped: 3 } }] })
  }))
  render(<AssistantOfficePanel auth={auth()} />)
  fireEvent.click(screen.getByText('全天候托管'))
  fireEvent.click(await screen.findByText('预览职责'))
  expect(screen.getByLabelText('长期职责')).toHaveValue(goal)
  fireEvent.change(screen.getByLabelText('托管方式'), { target: { value: 'changes' } })
  expect(screen.getByText('确认开启')).toBeDisabled()
  fireEvent.change(screen.getByLabelText('关联项目'), { target: { value: 'a' } })
  expect(mutations).toEqual([])
  click('确认开启')
  expect(await screen.findByText(/4 次有效检查中，3 次未调用模型/)).toBeVisible()
  expect(mutations).toEqual([{ action: 'createSmart', mode: 'changes', projectId: 'a', goal, hours: 24 }])
})

it('ticket follow shows evidence, offer dismissal never creates a schedule', async () => {
  const mutations: unknown[] = []
  const identifier = 'AA-1'
  vi.stubGlobal('fetch', vi.fn(async (_: string, init: RequestInit) => {
    if (init.method === 'PUT') mutations.push(JSON.parse(String(init.body)))
    return Response.json({ ...base, focus: [{ identifier, title: '发版', reason: 'working', next: '核对回执' }],
      idea: mutations.length < 2 ? { id: 'sample', goal: '核对交付', count: 4 } : undefined,
      follows: mutations.length ? [{ identifier, title: '发版', next: '已关单', status: 'done', evidence: 'release-1' }] : [] })
  }))
  render(<AssistantOfficePanel auth={auth()} />)
  fireEvent.click(screen.getByText('全天候托管'))
  fireEvent.click(await screen.findByRole('button', { name: '跟进到结果 AA-1' }))
  expect(await screen.findByText('验收记录：release-1')).toBeVisible()
  click('不再建议')
  expect(mutations).toEqual([{ action: 'follow', identifier }, { action: 'dismissIdea', id: 'sample' }])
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

it('background check is distinct from opening the panel; acknowledgement and drafted review never dispatch without confirmation',async()=>{
  const changes: object[]=[]
  const c={lastSweep:null,recoveredAt:null,gapMs:0,stale:1,overdue:0,waiting:0,unresolved:1,delivered:2,
    receipts:[{key:'proof',label:'历史操作',detail:'未重发',issue:true,at:Date.now()}],
    routineModel:'antigravity-gemini-4-neon',routing:[]}
  vi.stubGlobal('fetch',vi.fn(async(_:string,init:RequestInit)=>{
    if (init.method==='PUT') changes.push(JSON.parse(String(init.body)))
    return Response.json({...base,continuity:changes.length ? {...c,receipts:[],unresolved:0}:c,
      focus:[{identifier:'AA-9',title:'待核对',reason:'blocked',plan:{group:'prepare',signal:'核实网络',score:12}}],
      follows:[],duties:changes.length>1 ? [{id:'d',goal:'核实',enabled:true,
        usage:{model:'neon',input:20,output:5,cacheRead:18},allowance:{until:Date.now()+10000,state:'active',daily:1,used:1}}]:[]})
  }))
  render(<AssistantOfficePanel auth={auth()}/>)
  fireEvent.click(screen.getByText('全天候托管'))
  expect(await screen.findByText('等待首轮后台检查')).toBeVisible()
  click('已知悉，不重发')
  await vi.waitFor(()=>expect(screen.queryByText('已知悉，不重发')).toBeNull())
  click('拟定复查职责')
  const goal=(screen.getByLabelText('长期职责') as HTMLTextAreaElement).value
  expect(goal).toContain('AA-9')
  expect(screen.getByLabelText('授权期限')).toHaveValue('7')
  expect(changes).toEqual([{action:'reviewed',key:'proof'}])
  click('确认开启')
  expect(await screen.findByText(/近 24 小时已用 1\/1 次/)).toBeVisible()
  expect(screen.getByText(/缓存读取 18/)).toBeVisible()
  expect(changes[1]).toEqual({action:'createLimited',days:7,daily:1,hours:24,goal,mode:'normal'})
})
