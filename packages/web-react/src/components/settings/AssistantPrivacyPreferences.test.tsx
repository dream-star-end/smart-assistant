import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { useState } from 'react'
import { createMemoryAuthSession } from '../../lib/authSession'
import type { PrefsView } from '../../lib/modelPreferences'
import { AssistantPrivacyPreferences } from './AssistantPrivacyPreferences'
afterEach(cleanup)
test('default off; editing, opening and cancelling never write; explicit consent saves scoped data', async () => {
  const auth = createMemoryAuthSession(() => {})
  const writes = vi.fn(async (_patch: Record<string, unknown>) => {})
  function Harness() {
    const [profile, setProfile] = useState<PrefsView['system_assistant_profile']>()
    return <AssistantPrivacyPreferences privacySupport={{ version: 1, state: 'ready' }} auth={auth} sessionId="scope-a" profile={profile} onPatch={async p => { await writes(p); setProfile(p.system_assistant_profile as PrefsView['system_assistant_profile']) }} />
  }
  render(<Harness />)
  const toggle = screen.getByRole('switch', { name: '本会话使用称呼' })
  expect(toggle).toHaveAttribute('aria-checked', 'false')
  fireEvent.change(screen.getByRole('textbox', { name: '助手称呼' }), { target: { value: '小林' } })
  fireEvent.click(toggle)
  let dialog = await screen.findByRole('dialog')
  expect(writes).not.toHaveBeenCalled()
  expect(within(dialog).getByText('称呼：小林')).toBeVisible()
  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
  expect(writes).not.toHaveBeenCalled()
  fireEvent.click(toggle)
  dialog = await screen.findByRole('dialog')
  fireEvent.click(within(dialog).getByRole('button', { name: '确认保存' }))
  await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'))
  expect(writes).toHaveBeenCalledExactlyOnceWith({ system_assistant_profile: { enabled: true, nickname: '小林', sessionId: 'scope-a' } })
})
test('failed withdrawal retains the controlled preference and reports failure', async () => {
  const auth = createMemoryAuthSession(() => {})
  const writes = vi.fn(async () => { throw new Error('保存失败，请重试') })
  render(<AssistantPrivacyPreferences privacySupport={{ version: 1, state: 'ready' }} auth={auth} sessionId="scope-a" profile={{ enabled: true, nickname: '小林', sessionId: 'scope-a' }} onPatch={writes} />)
  fireEvent.click(screen.getByRole('switch', { name: '本会话使用称呼' }))
  const dialog = await screen.findByRole('dialog')
  expect(writes).not.toHaveBeenCalled()
  fireEvent.click(within(dialog).getByRole('button', { name: '确认保存' }))
  await screen.findByText('保存失败，请重试')
  expect(screen.getByRole('switch', { name: '本会话使用称呼', hidden: true })).toHaveAttribute('aria-checked', 'true')
  expect(writes).toHaveBeenCalledExactlyOnceWith({ system_assistant_profile: null })
})
test('a new identity cannot confirm a sheet prepared by the previous identity', async () => {
  const auth = createMemoryAuthSession(() => {})
  const writes = vi.fn(async (_patch: Record<string, unknown>) => {})
  render(<AssistantPrivacyPreferences privacySupport={{ version: 1, state: 'ready' }} auth={auth} sessionId="scope-a" profile={{ enabled: true, nickname: '小林', sessionId: 'scope-a' }} onPatch={writes} />)
  fireEvent.click(screen.getByRole('switch', { name: '本会话使用称呼' }))
  const dialog = await screen.findByRole('dialog')
  auth.beginIdentity()
  fireEvent.click(within(dialog).getByRole('button', { name: '确认保存' }))
  expect(writes).not.toHaveBeenCalled()
})

test('an old runtime cannot grant profile access and never displays an effective-off claim', () => {
  const auth = createMemoryAuthSession(() => {})
  const writes = vi.fn(async (_patch: Record<string, unknown>) => {})
  render(<AssistantPrivacyPreferences privacySupport={{ version: 1, state: 'upgrade_required' }} auth={auth} sessionId="scope-a" onPatch={writes} />)
  expect(screen.getByRole('textbox', { name: '助手称呼' })).toBeDisabled()
  expect(screen.getByRole('switch', { name: '本会话使用称呼' })).toBeDisabled()
  expect(screen.getByText(/旧版仍可能自动加载/)).toBeVisible()
  expect(screen.queryByText('没有额外称呼或画像正文')).not.toBeInTheDocument()
  expect(writes).not.toHaveBeenCalled()
})
test('an unknown runtime still allows withdrawal of a saved grant', async () => {
  const auth = createMemoryAuthSession(() => {})
  const writes = vi.fn(async (_patch: Record<string, unknown>) => {})
  render(<AssistantPrivacyPreferences auth={auth} sessionId="scope-a" profile={{ enabled: true, nickname: 'fixture', sessionId: 'scope-a' }} onPatch={writes} />)
  fireEvent.click(screen.getByRole('switch', { name: '本会话使用称呼' }))
  const dialog = await screen.findByRole('dialog')
  expect(within(dialog).getByText(/旧环境的画像加载仍需更新/)).toBeVisible()
  fireEvent.click(within(dialog).getByRole('button', { name: '确认保存' }))
  await waitFor(() => expect(writes).toHaveBeenCalledExactlyOnceWith({ system_assistant_profile: null }))
})

test('runtime support lost while the confirmation sheet is open cannot create a new grant', async () => {
  const auth = createMemoryAuthSession(() => {})
  const writes = vi.fn(async (_patch: Record<string, unknown>) => {})
  const view = render(<AssistantPrivacyPreferences privacySupport={{ version: 1, state: 'ready' }} auth={auth} sessionId="scope-a" onPatch={writes} />)
  fireEvent.change(screen.getByRole('textbox', { name: '助手称呼' }), { target: { value: 'fixture' } })
  fireEvent.click(screen.getByRole('switch', { name: '本会话使用称呼' }))
  await screen.findByRole('dialog')
  view.rerender(<AssistantPrivacyPreferences privacySupport={{ version: 1, state: 'unknown' }} auth={auth} sessionId="scope-a" onPatch={writes} />)
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '确认保存' }))
  expect(writes).not.toHaveBeenCalled()
  await screen.findByText('运行环境状态已变化，请更新后重新授权。')
})

test('自动从对话中学习记忆（Auto-Dream）全局开关复用 auto_dream_enabled 偏好并联动禁用/错误态', async () => {
  const auth = createMemoryAuthSession(() => {})
  const writes = vi.fn(async (_patch: Record<string, unknown>) => {})
  function Harness() {
    const [enabled, setEnabled] = useState(false)
    return (
      <AssistantPrivacyPreferences
        privacySupport={{ version: 1, state: 'ready' }}
        auth={auth}
        sessionId="scope-a"
        autoDreamEnabled={enabled}
        onPatch={async (p) => {
          await writes(p)
          if (typeof p.auto_dream_enabled === 'boolean') setEnabled(p.auto_dream_enabled)
        }}
      />
    )
  }

  const first = render(<Harness />)
  const autoDreamSwitch = screen.getByRole('switch', { name: '自动从对话中学习记忆（Auto-Dream）' })
  expect(autoDreamSwitch).toHaveAttribute('aria-checked', 'false')

  fireEvent.click(autoDreamSwitch)
  await waitFor(() => expect(autoDreamSwitch).toHaveAttribute('aria-checked', 'true'))
  expect(writes).toHaveBeenCalledWith({ auto_dream_enabled: true })

  fireEvent.click(autoDreamSwitch)
  await waitFor(() => expect(autoDreamSwitch).toHaveAttribute('aria-checked', 'false'))
  expect(writes).toHaveBeenCalledWith({ auto_dream_enabled: false })
  first.unmount()

  // 套餐不支持时开关置灰并给出直白说明
  render(
    <AssistantPrivacyPreferences
      privacySupport={{ version: 1, state: 'ready' }}
      auth={auth}
      sessionId="scope-a"
      autoDreamEnabled={false}
      autoDreamFeature={{
        eligible: false,
        available: true,
        enabled: false,
        legacy_enabled: false,
        effective: false,
        minimum_plan_code: 'max',
        min_interval_hours: 24,
        min_new_sessions: 3,
      }}
      onPatch={writes}
    />,
  )
  expect(screen.getByRole('switch', { name: '自动从对话中学习记忆（Auto-Dream）' })).toBeDisabled()
  expect(screen.getByText(/当前套餐暂未包含此功能/)).toBeVisible()
})
