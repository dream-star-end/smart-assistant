import { renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { AuthSession } from '../lib/types'
import { useAgentGate } from './useAgentGate'

const mockAuth: AuthSession = {
  getAccessToken: () => 'tok-test',
  refresh: async () => 'tok-test',
  snapshot: () => ({ token: 'tok-test', epoch: 1 }),
} as unknown as AuthSession

afterEach(() => {
  vi.restoreAllMocks()
})

describe('useAgentGate direct /api/agent/status probe', () => {
  test('calls GET /api/agent/status directly and transitions ondemand runtime to ready', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          runtime_ready: true,
          ondemand: true,
          subscription: null,
          container: null,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )

    const { result } = renderHook(() => useAgentGate(mockAuth, true))

    await waitFor(() => {
      expect(result.current.ready).toBe(true)
      expect(result.current.access).toBe(true)
      expect(result.current.phase.kind).toBe('ready')
    })

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = fetchSpy.mock.calls[0]!
    expect(String(url)).toBe('/api/agent/status')
    expect((init?.headers as Record<string, string>)?.Authorization).toBe('Bearer tok-test')
  })
})
