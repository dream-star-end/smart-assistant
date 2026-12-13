import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'

import { createMemoryAuthSession } from '../../lib/authSession'
import type { ProvidersView, StudioProjectView } from '../../lib/studio/types'
import { StudioFlow } from './StudioFlow'

vi.mock('../chat/LiveBrowserStage', () => ({
  LiveBrowserStage: ({ agentId, handoffRequest }: { agentId: string; handoffRequest: object }) => (
    <output data-testid="stage">{JSON.stringify({ agentId, handoffRequest })}</output>
  ),
}))
vi.mock('./StudioCreative', () => ({ StudioCreative: () => null }))
vi.mock('./StudioFlowComposer', () => ({ StudioFlowComposer: () => <textarea aria-label="草稿" /> }))
afterEach(cleanup)

const props = {
  auth: createMemoryAuthSession(vi.fn(), 'owner'),
  view: {} as StudioProjectView,
  selected: [],
  compact: false,
  showing: true,
  request: { seq: 0 },
  onDismiss: vi.fn(),
  onRefresh: vi.fn(),
  onApplied: vi.fn(),
}
test('owner opens the dedicated Flow browser and returns to the very same draft', async () => {
  render(<StudioFlow {...props} providers={{ creative: {} } as ProvidersView} />)
  const draft = screen.getByLabelText('草稿')
  fireEvent.change(draft, { target: { value: '为什么天空是蓝色的？' } })
  fireEvent.click(screen.getByRole('button', { name: 'Flow 连接' }))
  expect(draft).not.toBeVisible()
  expect(JSON.parse((await screen.findByTestId('stage')).textContent!)).toMatchObject({
    agentId: 'studio-flow',
    handoffRequest: { url: 'https://flow.google.com/', takeover: true, expand: true },
  })
  fireEvent.click(screen.getByRole('button', { name: '返回创作' }))
  expect(screen.queryByTestId('stage')).toBeNull()
  expect(draft).toBeVisible()
  expect(draft).toHaveValue('为什么天空是蓝色的？')
})
test('a catalog without the personal capability cannot mount the dedicated browser', () => {
  render(<StudioFlow {...props} providers={{} as ProvidersView} />)
  expect(screen.queryByRole('button', { name: 'Flow 连接' })).toBeNull()
})

test('an active service pool hides personal sign-in even for an owner with creative tools', () => {
  const providers = { creative: { pooled: true, engine: true, sfx: false, edge: true, upscale: false } }
  render(<StudioFlow {...props} providers={providers as ProvidersView} />)
  expect(screen.queryByRole('button', { name: 'Flow 连接' })).toBeNull()
  expect(screen.queryByTestId('stage')).toBeNull()
})
