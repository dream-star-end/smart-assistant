import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { createMemoryAuthSession } from '../../lib/authSession'
import { AssistantPrivacyPreferences } from './AssistantPrivacyPreferences'

afterEach(cleanup)

test('全局通用设置不再渲染单会话「本会话使用称呼」与重复的 Auto-Dream 开关', () => {
  const auth = createMemoryAuthSession(() => {})
  const writes = vi.fn(async (_patch: Record<string, unknown>) => {})
  const { container } = render(
    <AssistantPrivacyPreferences
      privacySupport={{ version: 1, state: 'ready' }}
      auth={auth}
      sessionId="scope-a"
      profile={{ enabled: true, nickname: '小林', sessionId: 'scope-a' }}
      autoDreamEnabled={true}
      onPatch={writes}
    />,
  )
  expect(container.firstChild).toBeNull()
  expect(screen.queryByRole('switch', { name: '本会话使用称呼' })).not.toBeInTheDocument()
  expect(screen.queryByRole('switch', { name: /Auto-Dream/ })).not.toBeInTheDocument()
  expect(writes).not.toHaveBeenCalled()
})
