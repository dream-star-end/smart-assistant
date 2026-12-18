import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { clearCachedAssistantPreferences } from '../../lib/assistantDesktopNotify'
import { normalizeAssistantPreferences } from '../../lib/assistantMode'
import { createMemoryAuthSession } from '../../lib/authSession'
import { AssistantPreferencesPanel } from './AssistantPreferencesPanel'
import { AssistantAutonomyPanel } from './AssistantAutonomyPanel'

afterEach(() => {
  cleanup()
  clearCachedAssistantPreferences()
  vi.unstubAllGlobals()
})

it('explains when the saved scope has no eligible origin without implying new authority', () => {
  const state = {
    mode: 'high', version: 1, days: 7, daily: 0, verify: true, research: true, changes: true,
    projects: [{ id: 'p', name: '项目' }], projectId: 'p', history: [], paused: false,
    startsAt: Date.now() - 1000, expiresAt: Date.now() + 86400000, used: 0, verificationStatus: 'no_origin',
  } as const
  const submit = vi.fn()
  const { rerender } = render(<AssistantAutonomyPanel state={state} saving={false} submit={submit} />)
  expect(screen.getByTestId('assistant-verification-status')).toHaveTextContent('其他对话的任务不会自动验收')
  rerender(<AssistantAutonomyPanel state={{...state, paused: true}} saving={false} submit={submit} />)
  expect(screen.queryByTestId('assistant-verification-status')).toBeNull()
  expect(submit).not.toHaveBeenCalled()
})

it('only shows coordination on capable gateways, persists revocation and rolls back a rejected grant', async () => {
  const auth = createMemoryAuthSession(() => {}, 'token')
  const changes: boolean[] = []
  const prefs = normalizeAssistantPreferences()
  const onPrefsChange = vi.fn()
  vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
    if (init?.method !== 'PUT') return Response.json({ ok: true })
    const enabled = JSON.parse(String(init.body)).sessionCoordinationEnabled
    changes.push(enabled)
    return enabled ? Response.json({ ok: false }) :
      Response.json({ ok: true, preferences: { ...prefs, sessionCoordinationEnabled: false } })
  })
  const view = (enabled?: boolean) => (
    <AssistantPreferencesPanel auth={auth} cachedPrefs={{ ...prefs, sessionCoordinationEnabled: enabled }} onPrefsChange={onPrefsChange} />
  )
  const { rerender } = render(view())
  const label = '普通对话跨会话协调'
  expect(screen.queryByLabelText(label)).toBeNull()
  rerender(view(true))
  const control = await screen.findByLabelText(label)
  expect(control).toHaveAttribute('aria-checked', 'true')
  fireEvent.click(control)
  await waitFor(() => expect(control).toBeEnabled())
  expect(control).toHaveAttribute('aria-checked', 'false')
  fireEvent.click(control)
  await waitFor(() => expect(control).toHaveAttribute('aria-checked', 'false'))
  expect(changes).toEqual([false, true])
})

it('grants only after owner acknowledgement, preserves revision and never grants on failed save',async()=>{
  const auth=createMemoryAuthSession(()=>{},'test')
  const prefs=normalizeAssistantPreferences({autonomy:{mode:'balanced',version:1,days:7,daily:0,
    projectId:'p',projects:[{name:'项目',id:'p'}],paused:false,research:true,changes:true,verify:false,
    used:0,history:[],startsAt:Date.now(),expiresAt:Date.now()+86400000}})
  const onPrefsChange=vi.fn()
  const writes:unknown[]=[]
  vi.stubGlobal('fetch',async (_url:unknown,init?:RequestInit)=>{
    if(init?.method!=='PUT')return Response.json({ok:true})
    const body=JSON.parse(String(init.body))
    writes.push(body)
    if(writes.length===1)return Response.json({ok:false},{status:409})
    return Response.json({ok:true,preferences:{...prefs,autonomy:{...prefs.autonomy,
      ...body.autonomyChange.grant,version:2}}})
  })
  render(<AssistantPreferencesPanel auth={auth} cachedPrefs={prefs} onPrefsChange={onPrefsChange}/>)
  fireEvent.click(screen.getByRole('button',{name:'高度自主'}))
  expect(writes).toEqual([])
  const button=screen.getByRole('button',{name:/保存并续期/})
  fireEvent.click(button)
  expect(await screen.findByRole('alert')).toHaveTextContent('未保存')
  expect(onPrefsChange).not.toHaveBeenCalled()
  expect(writes[0]).toEqual({autonomyChange:{action:'save',version:1,grant:{
    mode:'high',days:7,projectId:'p',daily:0,verify:true,research:true,changes:true}}})
  expect(screen.queryByTestId('assistant-pref-budget-switch')).toBeNull()
  fireEvent.click(button)
  await waitFor(()=>expect(onPrefsChange).toHaveBeenCalledWith(
    expect.objectContaining({autonomy:expect.objectContaining({mode:'high',version:2})})))
})
