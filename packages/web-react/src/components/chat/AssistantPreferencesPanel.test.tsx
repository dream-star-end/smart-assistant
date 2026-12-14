import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { clearCachedAssistantPreferences } from '../../lib/assistantDesktopNotify'
import { normalizeAssistantPreferences } from '../../lib/assistantMode'
import { createMemoryAuthSession } from '../../lib/authSession'
import { AssistantPreferencesPanel } from './AssistantPreferencesPanel'

afterEach(() => {
  cleanup()
  clearCachedAssistantPreferences()
  vi.unstubAllGlobals()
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
