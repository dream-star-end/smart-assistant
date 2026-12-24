import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import { subscribeWorkbenchProjection, type WorkbenchProjectionInput } from '../lib/chat/inspectorState'
import { CodeBlock } from './CodeBlock'
import { ToastProvider } from './ui'

afterEach(() => {
  cleanup()
  localStorage.clear()
})

// M-20:剪贴板写入失败(http 非安全上下文 / 权限被拒)此前被静默吞掉,用户不知道复制没成功。
test('代码复制失败时弹出提示，而不是静默', async () => {
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
    configurable: true,
  })
  render(
    <ToastProvider>
      <CodeBlock language="ts">const answer = 42;</CodeBlock>
    </ToastProvider>,
  )
  fireEvent.click(screen.getByRole('button', { name: '复制' }))
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('复制失败，请手动选中文本复制'))
  expect(screen.getByRole('button', { name: '复制' })).toHaveTextContent('复制')
})

test('代码复制按钮不会提交父表单，粗指针下命中高度为 44px', () => {
  render(<CodeBlock language="ts">const answer = 42;</CodeBlock>)
  const copy = screen.getByRole('button', { name: '复制' })
  expect(copy).toHaveAttribute('type', 'button')
  expect(copy).toHaveClass('[@media(hover:none)]:min-h-11')
})

test('点击换行后 pre 有 whitespace-pre-wrap，再点取消，并写入 localStorage', () => {
  render(<CodeBlock language="ts">const answer = 42;</CodeBlock>)
  const toggle = screen.getByRole('button', { name: '换行' })
  const pre = document.querySelector('pre')
  expect(pre?.className).not.toContain('whitespace-pre-wrap')
  fireEvent.click(toggle)
  expect(pre?.className).toContain('whitespace-pre-wrap')
  expect(toggle).toHaveAttribute('aria-pressed', 'true')
  expect(localStorage.getItem('oc_v5_code_wrap')).toBe('1')
  fireEvent.click(toggle)
  expect(pre?.className).not.toContain('whitespace-pre-wrap')
  expect(toggle).toHaveAttribute('aria-pressed', 'false')
  expect(localStorage.getItem('oc_v5_code_wrap')).toBe('0')
})

// OCV5-421: 历史里的长代码块默认折叠(展开按钮给出行数);流式中挂载的不折叠,结束时不跳动。
test('超过 40 行的历史代码块默认折叠,点「展开全部」后完整显示并可在顶栏再次收起', () => {
  const code = Array.from({ length: 120 }, (_, i) => `line ${i}`).join('\n')
  render(<CodeBlock language="ts" lineCount={120}>{code}</CodeBlock>)
  const pre = document.querySelector('pre')!
  expect(pre).toHaveAttribute('data-code-collapsed', 'true')
  fireEvent.click(screen.getByRole('button', { name: /展开全部（120 行）/ }))
  expect(pre).not.toHaveAttribute('data-code-collapsed')
  expect(screen.queryByRole('button', { name: /展开全部/ })).toBeNull()
  const collapseBtn = screen.getByRole('button', { name: '收起代码块' })
  fireEvent.click(collapseBtn)
  expect(pre).toHaveAttribute('data-code-collapsed', 'true')
})

test('流式中挂载的长代码块不折叠,生成结束后也保持展开', () => {
  const code = Array.from({ length: 120 }, (_, i) => `line ${i}`).join('\n')
  const { rerender } = render(<CodeBlock language="ts" live lineCount={120}>{code}</CodeBlock>)
  expect(document.querySelector('pre')).not.toHaveAttribute('data-code-collapsed')
  rerender(<CodeBlock language="ts" live={false} lineCount={120}>{code}</CodeBlock>)
  expect(document.querySelector('pre')).not.toHaveAttribute('data-code-collapsed')
})

test('短代码块不折叠;复制按钮复制的是完整内容', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  const code = Array.from({ length: 80 }, (_, i) => `line ${i}`).join('\n')
  render(<CodeBlock language="ts" lineCount={80}>{code}</CodeBlock>)
  fireEvent.click(screen.getByRole('button', { name: '复制' }))
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(code))
  render(<CodeBlock language="ts" lineCount={10}>short</CodeBlock>)
  expect(document.querySelectorAll('pre[data-code-collapsed]')).toHaveLength(1)
})

test('换行偏好同步到页面上其它代码块', () => {
  render(
    <>
      <CodeBlock language="ts">a</CodeBlock>
      <CodeBlock language="ts">b</CodeBlock>
    </>,
  )
  fireEvent.click(screen.getAllByRole('button', { name: '换行' })[0])
  for (const pre of document.querySelectorAll('pre')) expect(pre.className).toContain('whitespace-pre-wrap')
})

test('表头 sticky,外壳用 overflow-clip(不建滚动容器,sticky 才能生效)', () => {
  render(<CodeBlock language="ts">x</CodeBlock>)
  const header = screen.getByRole('button', { name: '复制' }).closest('div.sticky')
  expect(header).not.toBeNull()
  expect(header!.parentElement!.className).toContain('overflow-clip')
})

test('OCV5-838: 复制按钮定宽防抖且成功图标挂 .oc-check-pop，窄屏隐藏换行文字', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  render(<CodeBlock language="ts">const ok = true;</CodeBlock>)
  const copyBtn = screen.getByRole('button', { name: '复制' })
  expect(copyBtn).toHaveClass('min-w-[4.5rem]')
  const wrapBtn = screen.getByRole('button', { name: '换行' })
  expect(wrapBtn.querySelector('span')).toHaveClass('hidden', 'sm:inline')
  fireEvent.click(copyBtn)
  await waitFor(() => expect(copyBtn).toHaveTextContent('已复制'))
  expect(copyBtn.querySelector('svg')).toHaveClass('oc-check-pop')
})

test('长代码块横向滚动时左侧行号列固定（sticky left-0 bg-code）', () => {
  const code = 'const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\nconst e = 5;'
  render(<CodeBlock language="ts" lineCount={5}>{code}</CodeBlock>)
  const gutter = screen.getByTestId('codeblock-line-numbers')
  expect(gutter).toHaveClass('sticky', 'left-0', 'bg-code')
})

test('A6: 复制状态定时器连点重置且卸载时清理，避免悬空回调', async () => {
  vi.useFakeTimers()
  try {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout')
    const { unmount } = render(<CodeBlock language="ts">const a = 1;</CodeBlock>)
    const copyBtn = screen.getByRole('button', { name: '复制' })

    fireEvent.click(copyBtn)
    await vi.waitFor(() => expect(copyBtn).toHaveTextContent('已复制'))

    // 1000ms 后再次点击，应清理前一个定时器并从此刻重新计时 1500ms
    await vi.advanceTimersByTimeAsync(1000)
    fireEvent.click(copyBtn)
    await Promise.resolve()
    expect(clearSpy).toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1000)
    expect(copyBtn).toHaveTextContent('已复制')

    // 卸载前应清理尚未到期的定时器
    const clearsBeforeUnmount = clearSpy.mock.calls.length
    unmount()
    expect(clearSpy.mock.calls.length).toBeGreaterThan(clearsBeforeUnmount)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
    vi.restoreAllMocks()
  }
})

test('A6: 跨 Tab storage 事件同步 oc_v5_code_wrap 换行状态', () => {
  render(<CodeBlock language="ts">const a = 1;</CodeBlock>)
  const pre = document.querySelector('pre')!
  const toggle = screen.getByRole('button', { name: '换行' })
  expect(pre.className).not.toContain('whitespace-pre-wrap')
  expect(toggle).toHaveAttribute('aria-pressed', 'false')

  fireEvent(window, new StorageEvent('storage', { key: 'oc_v5_code_wrap', newValue: '1' }))
  expect(pre.className).toContain('whitespace-pre-wrap')
  expect(toggle).toHaveAttribute('aria-pressed', 'true')

  fireEvent(window, new StorageEvent('storage', { key: 'oc_v5_code_wrap', newValue: '0' }))
  expect(pre.className).not.toContain('whitespace-pre-wrap')
  expect(toggle).toHaveAttribute('aria-pressed', 'false')
})

test('U3 + U5: Sticky 顶栏使用 --z-sticky、行号列带 --fg-6 分隔线，点击「在工作台展开」投射完整代码（即使处于折叠态）', () => {
  const received: WorkbenchProjectionInput[] = []
  const unsub = subscribeWorkbenchProjection((input) => received.push(input))
  try {
    const code = Array.from({ length: 60 }, (_, i) => `const row_${i + 1} = ${i + 1};`).join('\n')
    render(
      <CodeBlock language="ts" lineCount={60}>
        {code}
      </CodeBlock>,
    )

    // 顶栏使用 --z-sticky（低于 --z-header），外壳强制 overflow: clip
    const header = screen.getByRole('button', { name: '复制' }).closest('div.sticky')!
    expect(header).toHaveClass('z-[var(--z-sticky)]')
    expect(header.parentElement).toHaveStyle({ overflow: 'clip' })

    // 行号列带 1px --fg-6 细腻分隔线
    const gutter = screen.getByTestId('codeblock-line-numbers')
    expect(gutter).toHaveClass('oc-code-line-numbers', 'border-[var(--fg-6)]')

    // 处于折叠态点击「在工作台展开」，仍投射全部 60 行代码
    expect(document.querySelector('pre')).toHaveAttribute('data-code-collapsed', 'true')
    fireEvent.click(screen.getByTestId('codeblock-dock-workbench'))
    expect(received).toHaveLength(1)
    expect(received[0]).toEqual({
      kind: 'code',
      language: 'ts',
      code,
      lineCount: 60,
    })

    // dockable=false 时隐藏投射按钮
    cleanup()
    render(
      <CodeBlock language="ts" lineCount={3} dockable={false}>
        {'const x = 1;\nconst y = 2;\nconst z = 3;'}
      </CodeBlock>,
    )
    expect(screen.queryByTestId('codeblock-dock-workbench')).toBeNull()
  } finally {
    unsub()
  }
})

