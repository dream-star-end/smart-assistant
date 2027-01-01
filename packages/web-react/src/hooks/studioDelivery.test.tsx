import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { ToastProvider } from '../components/ui/Toast'
import { createMemoryAuthSession } from '../lib/authSession'
import { STUDIO_PUSH_EVENT, emitStudioPush } from '../lib/studio/push'
import type { AuthSession } from '../lib/types'
import { useChatSocket } from './useChatSocket'
import { useInbox } from './useInbox'

const projectId = '016c1780-b341-473f-afed-000000000003'
const title = '媒体工坊有新成片'
function frame(id: unknown, type = 'compose.delivered') {
  return {
    type: 'sys.studio_event', projectId, status: 'running',
    event: { id, type, ts: new Date().toISOString(), message: '私人片名' },
  }
}

function Workspace({ auth, userId }: { auth: AuthSession; userId: string }) {
  const inbox = useInbox(auth, true)
  useChatSocket({ auth, userId, enabled: true, ready: true, laneReady: true, refreshInbox: inbox.refreshUnread })
  return <output aria-label="未读">{inbox.unreadCount}</output>
}

// Only the wire boundaries are fixtures. Exercise the transport, hook, unread GET and real toast.
async function connect(userId = '23') {
  const auth = createMemoryAuthSession(() => {}, 'fixture')
  const open = vi.spyOn(window, 'open').mockReturnValue(null)
  let reads = 0
  vi.stubGlobal('fetch', async (path: string) => {
    if (path !== '/api/me/messages/unread_count') return new Response(null, { status: 404 })
    return Response.json({ unread_count: ++reads })
  })
  let deliver: ((packet: unknown) => void) | undefined
  vi.stubGlobal('WebSocket', class {
    readyState = 1
    onmessage?: (e: { data: string }) => void
    constructor() {
      deliver = packet => this.onmessage?.({ data: JSON.stringify(packet) })
    }
    close() { this.readyState = 3 }
  })
  const view = render(<ToastProvider><Workspace auth={auth} userId={userId} /></ToastProvider>)
  const count = () => screen.getByLabelText('未读').textContent
  await waitFor(() => expect(count()).toBe('1'))
  await waitFor(() => expect(deliver).toBeDefined())
  const send = deliver!
  return { auth, open, view, count, send, reads: () => reads }
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

test('a committed delivery refreshes the badge and offers the film without navigating or exposing the frame', async () => {
  const { open, count, send, reads } = await connect()
  const hints: unknown[] = []
  const capture = (e: Event) => hints.push((e as CustomEvent).detail)
  window.addEventListener(STUDIO_PUSH_EVENT, capture)
  try {
    act(() => {
      emitStudioPush(null)
      window.dispatchEvent(new CustomEvent(STUDIO_PUSH_EVENT, { detail: frame('81') }))
      send(frame('81', 'compose.done'))
      send(frame('81', 'plan.delta'))
      send(frame(''))
      send(frame('synthetic'))
      send(frame(81))
      send({ ...frame('81'), projectId: '../other' })
    })
    expect(screen.queryByText(title)).toBeNull()
    expect(reads()).toBe(1)
    act(() => {
      send(frame('81'))
      send(frame('81'))
    })
    await waitFor(() => expect(count()).toBe('2'))
    expect(hints.at(-1)).toEqual({ projectId })
    expect(screen.getAllByText(title)).toHaveLength(1)
    expect(screen.queryByText('私人片名')).toBeNull()
    expect(open).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '打开工坊' }))
    expect(open).toHaveBeenCalledWith(`/studio/p/${projectId}?view=film`, '_blank', 'noopener,noreferrer')
  } finally {
    window.removeEventListener(STUDIO_PUSH_EVENT, capture)
  }
})

test('reopening a tab keeps delivery ids scoped to the account, including out-of-order ids', async () => {
  const first = await connect()
  act(() => first.send(frame('9007199254740993')))
  await screen.findByText(title)
  first.view.unmount()
  const second = await connect()
  act(() => second.send(frame('9007199254740993')))
  await waitFor(() => expect(second.count()).toBe('2'))
  expect(screen.queryByText(title)).toBeNull()
  act(() => second.send(frame('9007199254740992')))
  await screen.findByText(title)
  second.view.unmount()
  const other = await connect('24')
  act(() => other.send(frame('9007199254740993')))
  await screen.findByText(title)
})

test('a stale socket and an already shown action cannot follow a changed identity', async () => {
  const { auth, send, open, reads, count } = await connect()
  act(() => send(frame('41')))
  await waitFor(() => expect(count()).toBe('2'))
  const action = screen.getByRole('button', { name: '打开工坊' })
  act(() => {
    const epoch = auth.beginIdentity()
    auth.commitToken(epoch, 'replacement')
    fireEvent.click(action)
    send(frame('42'))
  })
  expect(open).not.toHaveBeenCalled()
  await waitFor(() => expect(screen.queryByText(title)).toBeNull())
  await waitFor(() => expect(count()).toBe('3')) // useInbox refreshes once for the identity change itself.
  expect(reads()).toBe(3)
})

test('hidden tabs refresh without consuming the foreground toast, which is temporary', async () => {
  const first = await connect()
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  act(() => first.send(frame('51')))
  await waitFor(() => expect(first.count()).toBe('2'))
  expect(screen.queryByText(title)).toBeNull()
  first.view.unmount()
  visibility.mockReturnValue('visible')
  const second = await connect()
  vi.useFakeTimers()
  await act(async () => second.send(frame('51')))
  expect(screen.getByText(title)).toBeTruthy()
  await act(async () => { await vi.advanceTimersByTimeAsync(9000) })
  expect(screen.queryByText(title)).toBeNull()
  expect(second.open).not.toHaveBeenCalled()
})
