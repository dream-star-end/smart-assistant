import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { InlineSelect } from './InlineSelect'
import { PanelHeader } from './Panel'
import { HeaderSlotProvider, QuietSurface } from './Quiet'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function stubViewport(md: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(min-width: 768px)' ? md : !md,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
}

function Shell({ children }: { children: React.ReactNode }) {
  const [slot, setSlot] = useState<HTMLDivElement | null>(null)
  return (
    <QuietSurface>
      <HeaderSlotProvider value={slot}>
        <div data-testid="slot" ref={setSlot} />
        <div data-testid="panel">{children}</div>
      </HeaderSlotProvider>
    </QuietSurface>
  )
}

test('窄屏 + 插槽：页面标题只留给读屏，操作搬进上下文行插槽', () => {
  stubViewport(false)
  render(
    <Shell>
      <PanelHeader title="技能" hint="说明" action={<button type="button">市场</button>} />
    </Shell>,
  )
  const header = document.querySelector('[data-panel-header]')
  expect(header).toHaveClass('sr-only')
  expect(screen.getByRole('heading', { name: '技能' })).toBeInTheDocument()
  expect(screen.getByTestId('slot')).toContainElement(screen.getByRole('button', { name: '市场' }))
  expect(screen.getByTestId('panel')).not.toContainElement(screen.getByRole('button', { name: '市场' }))
})

test('桌面 + 插槽：与窄屏一致，标题只留给读屏、操作进上下文行（OCV5-362：与设置中心一样不放页面大标题）', () => {
  stubViewport(true)
  render(
    <Shell>
      <PanelHeader title="技能" action={<button type="button">市场</button>} />
    </Shell>,
  )
  expect(document.querySelector('[data-panel-header]')).toHaveClass('sr-only')
  expect(screen.getByTestId('slot')).toContainElement(screen.getByRole('button', { name: '市场' }))
})

test('没有插槽（管理中心之外）时窄屏也不收起标题', () => {
  stubViewport(false)
  render(
    <QuietSurface>
      <PanelHeader title="技能" action={<button type="button">市场</button>} />
    </QuietSurface>,
  )
  expect(document.querySelector('[data-panel-header]')).not.toHaveClass('sr-only')
})

test('InlineSelect：无框的行内取值，可见标签是真 <label>，切换透出值', () => {
  const onValueChange = vi.fn()
  render(
    <InlineSelect
      id="agent"
      label="智能体"
      value="main"
      onValueChange={onValueChange}
      options={[
        { value: 'main', label: '全能助手' },
        { value: 'xhs', label: '小红书运营' },
      ]}
    />,
  )
  const select = screen.getByRole('combobox', { name: '智能体' })
  expect(select.closest('.oc-inline-select')).not.toBeNull()
  expect(select).toHaveAttribute('data-variant', 'ghost')
  expect(select).toHaveAttribute('title', '全能助手')
  fireEvent.click(select)
  fireEvent.click(screen.getByRole('option', { name: '小红书运营' }))
  expect(onValueChange).toHaveBeenCalledWith('xhs')
})
