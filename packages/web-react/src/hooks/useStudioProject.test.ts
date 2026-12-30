import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

const project = vi.fn()
vi.mock('../lib/studio/api', () => ({
  studioApi: { project: (...args: unknown[]) => project(...args) },
  StudioApiError: class StudioApiError extends Error {},
}))
vi.mock('../lib/api', () => ({ AuthEpochStaleError: class AuthEpochStaleError extends Error {} }))

import { emitStudioPush } from '../lib/studio/push'
import { STUDIO_POLL_MS, useStudioProject } from './useStudioProject'

const view = (status: string) => ({
  project: { id: 'p', status },
  shots: [],
  lines: [],
  assets: [],
  takes: [],
  events: [],
})

beforeEach(() => {
  vi.useFakeTimers()
  project.mockReset()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('useStudioProject polling (OCV5-593 code r1 P1)', () => {
  test('cancels pending reads on project change and unmount', async () => {
    project.mockImplementation(() => new Promise(() => {}))
    const auth = {} as never
    const { rerender, unmount } = renderHook((id: string) => useStudioProject(auth, id), { initialProps: 'p' })
    const first = project.mock.calls[0]![2] as AbortSignal
    rerender('q')
    expect(first.aborted).toBe(true)
    const second = project.mock.calls[1]![2] as AbortSignal
    expect(second.aborted).toBe(false)
    unmount()
    expect(second.aborted).toBe(true)
  })

  test('a response slower than the poll period still lands; no overlapping polls', async () => {
    project.mockResolvedValueOnce(view('running'))
    const auth = {} as never
    const { result } = renderHook(() => useStudioProject(auth, 'p'))
    await act(async () => {})
    expect(result.current.state).toMatchObject({
      state: 'ready',
      view: { project: { status: 'running' } },
    })

    // Every later GET takes 4 s, longer than the 3 s poll period.
    project.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(view('done')), 4000)),
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STUDIO_POLL_MS)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STUDIO_POLL_MS)
    })
    expect(project).toHaveBeenCalledTimes(2) // initial + one poll; the second tick was skipped
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(result.current.state).toMatchObject({
      state: 'ready',
      view: { project: { status: 'done' } },
    })
  })
})

describe('director activity in a paused project', () => {
  test('polls only a recent, unfinished last director reply and ignores orphaned older turns', async () => {
    const turn = { role: 'assistant', status: 'streaming', updatedAt: new Date().toISOString() }
    const projectWith = (...directorTurns: unknown[]) => ({
      ...view('draft'), workflow: { nodes: [], edges: [], directorTurns },
    })
    project.mockResolvedValueOnce(projectWith(turn))
      .mockResolvedValueOnce(projectWith(turn, { ...turn, status: 'done' }))
      .mockResolvedValue(projectWith({ ...turn, updatedAt: '2020-01-01T00:00:00Z' }))
    const auth = {} as never
    const { result } = renderHook(() => useStudioProject(auth, 'p'))
    await act(async () => {})
    await act(async () => { await vi.advanceTimersByTimeAsync(STUDIO_POLL_MS) })
    expect(project).toHaveBeenCalledTimes(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(STUDIO_POLL_MS) })
    expect(project).toHaveBeenCalledTimes(2)
    await act(async () => { result.current.refresh() })
    await act(async () => { await vi.advanceTimersByTimeAsync(STUDIO_POLL_MS) })
    expect(project).toHaveBeenCalledTimes(3)
  })

  test('refreshes a submitted instruction until it is interpreted, then stops', async () => {
    project.mockResolvedValueOnce({ ...view('paused'), annotations: [{status:'sent', interpretation:null}] })
      .mockResolvedValue({ ...view('paused'), annotations: [{status:'sent', interpretation:{op:'retime_shot',state:null}}] })
    const auth = {} as never
    renderHook(() => useStudioProject(auth,'p'))
    await act(async () => {})
    await act(async () => { await vi.advanceTimersByTimeAsync(STUDIO_POLL_MS) })
    expect(project).toHaveBeenCalledTimes(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(STUDIO_POLL_MS) })
    expect(project).toHaveBeenCalledTimes(2)
  })
})

describe('useStudioProject push (OCV5-593 FE-6)', () => {
  test('a push for this project reloads it; other projects do not; a reopened socket does', async () => {
    project.mockResolvedValue(view('done'))
    const auth = {} as never
    renderHook(() => useStudioProject(auth, 'p'))
    await act(async () => {})
    expect(project).toHaveBeenCalledTimes(1)
    await act(async () => {
      emitStudioPush('other')
    })
    expect(project).toHaveBeenCalledTimes(1)
    await act(async () => {
      emitStudioPush('p')
    })
    expect(project).toHaveBeenCalledTimes(2)
    await act(async () => {
      emitStudioPush(null)
    })
    expect(project).toHaveBeenCalledTimes(3)
  })

  test('a push during a request reloads once more after it, not in parallel', async () => {
    project.mockResolvedValueOnce(view('done'))
    const auth = {} as never
    const { result } = renderHook(() => useStudioProject(auth, 'p'))
    await act(async () => {})
    let release: (v: unknown) => void = () => {}
    project.mockImplementationOnce(() => new Promise((r) => (release = r)))
    project.mockResolvedValueOnce(view('running'))
    await act(async () => {
      emitStudioPush('p')
      emitStudioPush('p')
    })
    expect(project).toHaveBeenCalledTimes(2)
    await act(async () => {
      release(view('done'))
    })
    expect(project).toHaveBeenCalledTimes(3)
    expect(result.current.state).toMatchObject({ view: { project: { status: 'running' } } })
  })
})

describe('useStudioProject refresh (OCV5-593 FE-6 r2 P1)', () => {
  test('a refresh while a request is out does not start a second one; it runs once after', async () => {
    project.mockResolvedValueOnce(view('done'))
    const auth = {} as never
    const { result } = renderHook(() => useStudioProject(auth, 'p'))
    await act(async () => {})
    let release: (v: unknown) => void = () => {}
    project.mockImplementationOnce(() => new Promise((r) => (release = r)))
    project.mockResolvedValueOnce(view('done'))
    await act(async () => {
      result.current.refresh()
      result.current.refresh()
      result.current.refresh()
    })
    expect(project).toHaveBeenCalledTimes(2)
    await act(async () => {
      release(view('done'))
    })
    expect(project).toHaveBeenCalledTimes(3)
  })
})

describe('useStudioProject backoff, degraded state and applyWorkflow fence (OCV5-1520)', () => {
  test('tracks consecutive poll failures, backs off, and recovers on retryNow', async () => {
    project.mockResolvedValueOnce(view('running'))
    const auth = {} as never
    const { result } = renderHook(() => useStudioProject(auth, 'p'))
    await act(async () => {})
    expect(result.current.consecutiveErrors).toBe(0)

    project.mockRejectedValue(new Error('502 Bad Gateway'))
    // 1st failure at 3s -> backoff 6s
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STUDIO_POLL_MS)
    })
    expect(result.current.consecutiveErrors).toBe(1)

    // 2nd failure at +6s -> backoff 12s
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STUDIO_POLL_MS * 2)
    })
    expect(result.current.consecutiveErrors).toBe(2)

    // 3rd failure at +12s -> degraded threshold reached
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STUDIO_POLL_MS * 4)
    })
    expect(result.current.consecutiveErrors).toBe(3)

    // retryNow recovers cleanly
    project.mockResolvedValueOnce(view('done'))
    await act(async () => {
      result.current.retryNow()
    })
    expect(result.current.consecutiveErrors).toBe(0)
    expect(result.current.pollError).toBeNull()
    expect(result.current.state).toMatchObject({ view: { project: { status: 'done' } } })
  })

  test('applyWorkflow discards older in-flight GET responses so stale polls cannot overwrite local edits', async () => {
    const initial = {
      ...view('running'),
      workflow: {
        nodes: [{ id: 'n1', label: '旧节点', status: 'idle' }],
        edges: [],
        timeline: { clips: [], audioTracks: [], subtitles: 'burn', resolution: '1080p' },
        directorTurns: [],
      },
    }
    project.mockResolvedValueOnce(initial)
    const auth = {} as never
    const { result } = renderHook(() => useStudioProject(auth, 'p'))
    await act(async () => {})

    let releaseStalePoll: (v: unknown) => void = () => {}
    project.mockImplementationOnce(() => new Promise((r) => (releaseStalePoll = r)))
    await act(async () => {
      result.current.refresh()
    })

    // Local workflow edit lands while stale poll is still in flight
    act(() => {
      result.current.applyWorkflow({
        nodes: [{ id: 'n1', label: '新节点', status: 'idle' } as never],
      })
    })

    // Older poll returns stale snapshot -> must be ignored
    await act(async () => {
      releaseStalePoll(initial)
    })
    expect(
      result.current.state.state === 'ready'
        ? result.current.state.view.workflow?.nodes[0]?.label
        : null,
    ).toBe('新节点')
  })
})
