/**
 * 全屏查看器(ImageViewer)行为契约:
 *  - 全屏开合;顶栏 关闭/下载/分享/更多;底部 编辑/评论/调整大小 三动作(「移除」已下线)。
 *  - 下载/分享经点击时签名(get)—— 手势重签不回归。
 *  - 无 submitImageEdit → 三动作优雅降级(禁用)。
 *  - 进入 评论/调整大小/编辑 子模式;initialMode='edit' → 开图直达编辑器。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { byteCacheKey, imageByteCache } from '../lib/chat/imageBytes'
import { type ImageEditSubmit, ImageViewer } from './ImageViewer'
import { type ImageCommentSubmit, ImageEditActionsContext } from './chat/imageEditActions'

let objectUrlSeq = 0
beforeEach(() => {
  imageByteCache.clear()
  objectUrlSeq = 0
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob: Blob | MediaSource) => {
    const size = blob instanceof Blob ? blob.size : 0
    return `blob:size-${size}-${++objectUrlSeq}`
  })
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const SIGNED = 'https://signed.test/x.png'

type HarnessProps = {
  submitImageEdit?: (v: ImageEditSubmit) => Promise<void>
  // 评论门控 = ImageEditActionsContext.submitImageComment(无 prop),经下面 Provider 注入。
  submitImageComment?: (v: ImageCommentSubmit) => Promise<void>
  onOpenChange?: (o: boolean) => void
  signPath?: string | null
  get?: (opts?: { forceResign?: boolean }) => Promise<string | null>
  peek?: () => string | null
  initialMode?: 'view' | 'edit'
  src?: string
  alt?: string
  cacheIdentity?: string | null
  readOnly?: boolean
  referrerPolicy?: React.HTMLAttributeReferrerPolicy
}

function Harness({
  submitImageEdit,
  submitImageComment,
  onOpenChange,
  signPath = '/home/a.png',
  get,
  peek,
  initialMode,
  src = SIGNED,
  alt = '海报',
  cacheIdentity,
  readOnly,
  referrerPolicy,
}: HarnessProps) {
  const [open, setOpen] = useState(true)
  return (
    <ImageEditActionsContext.Provider value={{ submitImageComment }}>
      <ImageViewer
        open={open}
        onOpenChange={(o) => {
          setOpen(o)
          onOpenChange?.(o)
        }}
        src={src}
        alt={alt}
        signPath={signPath}
        cacheIdentity={cacheIdentity === undefined ? (signPath ?? null) : cacheIdentity}
        get={get ?? (async () => SIGNED)}
        peek={peek ?? (() => SIGNED)}
        submitImageEdit={submitImageEdit}
        initialMode={initialMode}
        readOnly={readOnly}
        referrerPolicy={referrerPolicy}
      />
    </ImageEditActionsContext.Provider>
  )
}

function streamResponse(text: string, status = 200): Response {
  const bytes = new TextEncoder().encode(text)
  return new Response(bytes, {
    status,
    headers: {
      'content-length': String(bytes.length),
      'content-type': status >= 200 && status < 300 ? 'image/png' : 'text/plain',
    },
  })
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

function captureAnchorClicks(): string[] {
  const hrefs: string[] = []
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    hrefs.push(this.href)
  })
  return hrefs
}

describe('ImageViewer 全屏查看器', () => {
  test('打开显示大图 + 三动作条,关闭收起(「移除」已下线)', () => {
    const onOpenChange = vi.fn()
    render(<Harness submitImageEdit={vi.fn()} onOpenChange={onOpenChange} />)
    expect(screen.getByAltText('海报')).toBeInTheDocument()
    for (const label of ['编辑', '评论', '调整大小']) {
      expect(screen.getByRole('button', { name: label })).toBeInTheDocument()
    }
    for (const label of ['关闭预览', '下载', '分享', '更多']) {
      expect(screen.getByRole('button', { name: label })).toHaveClass('[@media(hover:none)]:size-11')
    }
    // 「移除」已删除,不再出现。
    expect(screen.queryByRole('button', { name: '移除' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '关闭预览' }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(screen.queryByRole('button', { name: '编辑' })).not.toBeInTheDocument()
  })

  test('无 submitImageEdit → 三动作降级为 aria-disabled,点击给出原因而非静默吞掉(审计 M-13)', async () => {
    render(<Harness />)
    for (const label of ['编辑', '评论', '调整大小']) {
      expect(screen.getByRole('button', { name: label })).toHaveAttribute('aria-disabled', 'true')
    }
    // 触屏没有 title 提示:点下去要有一句原因,且不进入子模式。
    fireEvent.click(screen.getByRole('button', { name: '评论' }))
    expect(await screen.findByText('当前模型不支持图片评论')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: '0 条评论' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '调整大小' }))
    expect(await screen.findByText('当前模型不支持调整大小')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: '调整大小' })).not.toBeInTheDocument()
  })

  test('提示的 1.8s 定时器:新提示取代旧的,卸载时清掉,不在组件拆除后回写(OCV5-373)', () => {
    const setSpy = vi.spyOn(window, 'setTimeout')
    const clearSpy = vi.spyOn(window, 'clearTimeout')
    const noticeTimers = () =>
      setSpy.mock.calls.flatMap((call, i) =>
        call[1] === 1800 ? [setSpy.mock.results[i]?.value] : [],
      )
    const cleared = () => clearSpy.mock.calls.map((call) => call[0])
    const { unmount } = render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: '评论' }))
    fireEvent.click(screen.getByRole('button', { name: '调整大小' }))
    expect(screen.getByText('当前模型不支持调整大小')).toBeInTheDocument()
    const [first, second] = noticeTimers()
    expect(noticeTimers()).toHaveLength(2)
    // 旧提示的定时器作废,否则它会提前收掉新提示。
    expect(cleared()).toContain(first)
    expect(cleared()).not.toContain(second)
    unmount()
    // 卸载后不留定时器:全量测试里它曾在 jsdom 拆除后触发 setState → window is not defined。
    expect(cleared()).toContain(second)
  })

  test('只读外链查看器保留 no-referrer 且不暴露写交互', () => {
    render(
      <Harness
        src="https://cdn.test/inbox.png"
        signPath={null}
        cacheIdentity={null}
        readOnly
        referrerPolicy="no-referrer"
      />,
    )
    expect(screen.getByAltText('海报')).toHaveAttribute('referrerpolicy', 'no-referrer')
    expect(screen.getByRole('button', { name: '下载' })).toBeInTheDocument()
    for (const label of ['编辑', '评论', '调整大小', '分享', '更多']) {
      expect(screen.queryByRole('button', { name: label })).not.toBeInTheDocument()
    }
  })

  test("initialMode='edit' → 开图直达圈选编辑器", async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 500 }) as unknown as Response),
    )
    render(<Harness submitImageEdit={vi.fn()} initialMode="edit" />)
    // 不必点底部「编辑」,查看器一开即自动进入编辑器。
    expect(await screen.findByRole('button', { name: '关闭图片编辑器' })).toBeInTheDocument()
  })

  test('点评论 → 进入评论模式(0 条评论 + 空态提示)', () => {
    render(<Harness submitImageEdit={vi.fn()} submitImageComment={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '评论' }))
    expect(screen.getByRole('heading', { name: '0 条评论' })).toBeInTheDocument()
    expect(screen.getByText('点按图片添加评论')).toBeInTheDocument()
  })

  test('点调整大小 → 进入调整大小模式(五比例)', () => {
    render(<Harness submitImageEdit={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '调整大小' }))
    expect(screen.getByRole('heading', { name: '调整大小' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /16:9/ })).toBeInTheDocument()
  })

  test('下载 → 点击时经 get 现签,交原生下载', async () => {
    const hrefs = captureAnchorClicks()
    const get = vi.fn(async () => SIGNED)
    render(<Harness submitImageEdit={vi.fn()} get={get} />)
    fireEvent.click(screen.getByRole('button', { name: '下载' }))
    await waitFor(() => expect(hrefs.length).toBeGreaterThan(0))
    expect(get).toHaveBeenCalled()
    expect(hrefs.some((h) => h.includes('signed.test/x.png'))).toBe(true)
  })

  test('分享 → 无 navigator.share 时复制链接降级,并说明是会过期的临时链接(审计 M-25)', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    render(<Harness submitImageEdit={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '分享' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(SIGNED))
    expect(await screen.findByText(/已复制临时链接/)).toBeInTheDocument()
    expect(screen.queryByText('已复制链接')).not.toBeInTheDocument()
  })

  /** Radix DropdownMenu 触发钮在 pointerdown 上开合(不是 click)。 */
  function openMoreMenu() {
    const trigger = screen.getByRole('button', { name: '更多' })
    fireEvent.pointerDown(trigger, { button: 0, pointerType: 'mouse' })
    return trigger
  }

  test('更多菜单 → 新标签打开原图(手势内开新标签)', async () => {
    const hrefs: string[] = []
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      hrefs.push(this.href)
    })
    render(<Harness submitImageEdit={vi.fn()} peek={() => SIGNED} />)
    openMoreMenu()
    fireEvent.click(await screen.findByRole('menuitem', { name: /新标签打开原图/ }))
    await waitFor(() => expect(hrefs.some((h) => h.includes('signed.test/x.png'))).toBe(true))
  })

  // ── 审计 M-14 / M-25:「更多」是真菜单(语义 + 方向键 + 焦点管理);复制的是临时链接。 ──
  describe('「更多」菜单原语(M-14 / M-25)', () => {
    test('有 menu/menuitem 语义,键盘打开即聚焦首项,方向键在项间移动', async () => {
      render(<Harness submitImageEdit={vi.fn()} />)
      const trigger = screen.getByRole('button', { name: '更多' })
      expect(trigger).toHaveAttribute('aria-haspopup', 'menu')
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
      trigger.focus()
      fireEvent.keyDown(trigger, { key: 'Enter' })
      expect(trigger).toHaveAttribute('aria-expanded', 'true')
      const menu = await screen.findByRole('menu')
      const items = screen.getAllByRole('menuitem')
      expect(items.map((item) => item.textContent?.trim())).toEqual([
        '新标签打开原图',
        '复制临时链接',
      ])
      // 键盘打开 → 首项聚焦(鼠标打开时 Radix 按惯例把焦点留在菜单容器上)。
      await waitFor(() => expect(items[0]).toHaveFocus())
      expect(menu).toContainElement(items[0])
      // 方向键由当前聚焦项接住(roving tabindex),所以派给 activeElement。
      fireEvent.keyDown(items[0], { key: 'ArrowDown' })
      await waitFor(() => expect(items[1]).toHaveFocus())
      fireEvent.keyDown(items[1], { key: 'ArrowUp' })
      await waitFor(() => expect(items[0]).toHaveFocus())
    })

    test('菜单开着按 Esc 只关菜单、焦点回触发钮,查看器不关', async () => {
      const onOpenChange = vi.fn()
      render(<Harness submitImageEdit={vi.fn()} onOpenChange={onOpenChange} />)
      const trigger = openMoreMenu()
      await screen.findByRole('menu')
      fireEvent.keyDown(document.activeElement ?? document, { key: 'Escape' })
      await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
      expect(onOpenChange).not.toHaveBeenCalledWith(false)
      expect(screen.getByRole('button', { name: '编辑' })).toBeInTheDocument()
      await waitFor(() => expect(trigger).toHaveFocus())
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
    })

    test('「复制临时链接」→ 写剪贴板,并提示链接会失效', async () => {
      const writeText = vi.fn(async () => {})
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
      render(<Harness submitImageEdit={vi.fn()} />)
      openMoreMenu()
      fireEvent.click(await screen.findByRole('menuitem', { name: '复制临时链接' }))
      await waitFor(() => expect(writeText).toHaveBeenCalledWith(SIGNED))
      expect(await screen.findByText(/已复制临时链接/)).toBeInTheDocument()
      await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    })
  })

  test('点编辑 → 打开圈选编辑器(复用 ImageAnnotationEditor)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 500 }) as unknown as Response),
    )
    render(<Harness submitImageEdit={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    expect(await screen.findByRole('button', { name: '关闭图片编辑器' })).toBeInTheDocument()
  })

  test('ESC 逐层退出:评论模式按 ESC → 回到查看器(不直接关闭)(需求 §5)', () => {
    const onOpenChange = vi.fn()
    render(
      <Harness
        submitImageEdit={vi.fn()}
        submitImageComment={vi.fn()}
        onOpenChange={onOpenChange}
      />,
    )
    // 进入评论子模式
    fireEvent.click(screen.getByRole('button', { name: '评论' }))
    expect(screen.getByRole('heading', { name: '0 条评论' })).toBeInTheDocument()
    // ESC → 先退回 view(三动作条重现),不关整个查看器
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('heading', { name: '0 条评论' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '编辑' })).toBeInTheDocument()
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
  })

  // ── 审计 M-02 / M-03:Esc 先委托子模式;有未发送锚点时 X / Esc 先确认,不静默丢弃。 ──
  describe('评论模式 Esc 分层与脏状态保护', () => {
    function enterCommentWithAnchor() {
      fireEvent.click(screen.getByRole('button', { name: '评论' }))
      fireEvent.click(screen.getByRole('button', { name: '点按图片添加评论' }))
      fireEvent.change(screen.getByLabelText('描述编辑'), { target: { value: '换成红色' } })
      fireEvent.keyDown(screen.getByLabelText('描述编辑'), { key: 'Enter' })
      expect(screen.getByRole('heading', { name: '1 条评论' })).toBeInTheDocument()
    }

    test('输入框里按 Esc 只取消这条草稿:锚点保留、仍在评论模式', () => {
      render(<Harness submitImageEdit={vi.fn()} submitImageComment={vi.fn()} />)
      enterCommentWithAnchor()
      fireEvent.click(screen.getByRole('button', { name: '点按图片添加评论' }))
      fireEvent.keyDown(screen.getByLabelText('描述编辑'), { key: 'Escape' })
      expect(screen.queryByLabelText('描述编辑')).not.toBeInTheDocument()
      expect(screen.getByRole('heading', { name: '1 条评论' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: '评论 1' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: '编辑' })).not.toBeInTheDocument()
    })

    test('有锚点无草稿按 Esc → 弹「放弃评论」确认;继续评论留在原地,放弃才回浏览态', () => {
      render(<Harness submitImageEdit={vi.fn()} submitImageComment={vi.fn()} />)
      enterCommentWithAnchor()
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(screen.getByRole('alertdialog', { name: '放弃评论确认' })).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: '继续评论' }))
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
      expect(screen.getByRole('heading', { name: '1 条评论' })).toBeInTheDocument()
      // 确认层开着时再按 Esc = 关确认层(逐层退出),不是放弃。
      fireEvent.keyDown(document, { key: 'Escape' })
      fireEvent.keyDown(document, { key: 'Escape' })
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
      expect(screen.getByRole('heading', { name: '1 条评论' })).toBeInTheDocument()
      fireEvent.keyDown(document, { key: 'Escape' })
      fireEvent.click(screen.getByRole('button', { name: '放弃' }))
      expect(screen.getByRole('button', { name: '编辑' })).toBeInTheDocument()
    })

    test('有锚点点 X → 同样先确认,不直接丢', () => {
      render(<Harness submitImageEdit={vi.fn()} submitImageComment={vi.fn()} />)
      enterCommentWithAnchor()
      fireEvent.click(screen.getByRole('button', { name: '返回预览' }))
      expect(screen.getByRole('alertdialog', { name: '放弃评论确认' })).toBeInTheDocument()
      expect(screen.getByRole('heading', { name: '1 条评论' })).toBeInTheDocument()
    })
  })

  test('三模式(编辑/评论/调整大小)均可从查看器底部动作条直达(需求 §2)', () => {
    render(<Harness submitImageEdit={vi.fn()} submitImageComment={vi.fn()} />)
    // 底部三动作齐全且可用
    for (const label of ['编辑', '评论', '调整大小']) {
      expect(screen.getByRole('button', { name: label })).toBeEnabled()
    }
  })

  test('首帧/加载中点下载并重复点击 → 复用唯一原图 fetch,完成后只保存一次', async () => {
    const src = '/api/media-signed?t=long'
    const gate = deferred<Response>()
    const fetchMock = vi.fn(() => gate.promise)
    vi.stubGlobal('fetch', fetchMock)
    const hrefs = captureAnchorClicks()

    render(<Harness src={src} signPath="/home/agent/long.png" get={async () => src} />)
    // 紧跟首帧点击,不等下载状态 effect 稳定；idle/loading 都不得另开 native 请求。
    fireEvent.click(screen.getByRole('button', { name: '下载' }))
    fireEvent.click(screen.getByRole('button', { name: '下载' }))
    expect(hrefs).toHaveLength(0)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

    await act(async () => {
      gate.resolve(streamResponse('12345678'))
    })
    await waitFor(() => expect(hrefs).toHaveLength(1))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(hrefs[0]).toContain('blob:size-8-')
  })

  test('原图 Blob 已加载 → 下载零新增 fetch', async () => {
    const src = '/api/media-signed?t=cached'
    const path = '/home/agent/cached.png'
    imageByteCache.set(byteCacheKey(path, null), new Blob(['cached-bytes']))
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const hrefs = captureAnchorClicks()

    render(<Harness src={src} signPath={path} get={async () => src} />)
    await waitFor(() =>
      expect(screen.getByAltText('海报').getAttribute('src')).toContain('blob:size-12-'),
    )
    fireEvent.click(screen.getByRole('button', { name: '下载' }))
    await waitFor(() => expect(hrefs).toHaveLength(1))
    expect(hrefs[0]).toContain('blob:size-12-')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  test('A Blob 残留窗口切到 B 后点下载 → 只保存 B,不把 A 命名成 B', async () => {
    const srcA = '/api/media-signed?t=a'
    const srcB = '/api/media-signed?t=b'
    const pathA = '/home/agent/a.png'
    const pathB = '/home/agent/b.png'
    imageByteCache.set(byteCacheKey(pathA, null), new Blob(['aaa']))
    const gateB = deferred<Response>()
    const fetchMock = vi.fn(() => gateB.promise)
    vi.stubGlobal('fetch', fetchMock)
    const hrefs = captureAnchorClicks()

    const view = render(<Harness src={srcA} signPath={pathA} get={async () => srcA} />)
    await waitFor(() =>
      expect(screen.getByAltText('海报').getAttribute('src')).toContain('blob:size-3-'),
    )
    view.rerender(<Harness src={srcB} signPath={pathB} get={async () => srcB} alt="B图" />)
    fireEvent.click(screen.getByRole('button', { name: '下载' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(hrefs).toHaveLength(0)

    await act(async () => {
      gateB.resolve(streamResponse('bbbbbbb'))
    })
    await waitFor(() => expect(hrefs).toHaveLength(1))
    expect(hrefs[0]).toContain('blob:size-7-')
    expect(hrefs[0]).not.toContain('blob:size-3-')
  })

  test('A pending 后切 B,A 迟到 → 不触发任何下载', async () => {
    const srcA = '/api/media-signed?t=a-late'
    const srcB = '/api/media-signed?t=b-wait'
    const gateA = deferred<Response>()
    const gateB = deferred<Response>()
    const fetchMock = vi.fn((url: string) =>
      url.includes('a-late') ? gateA.promise : gateB.promise,
    )
    vi.stubGlobal('fetch', fetchMock)
    const hrefs = captureAnchorClicks()

    const view = render(
      <Harness src={srcA} signPath="/home/agent/a-late.png" get={async () => srcA} />,
    )
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: '下载' }))
    view.rerender(<Harness src={srcB} signPath="/home/agent/b-wait.png" get={async () => srcB} />)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))

    await act(async () => {
      gateA.resolve(streamResponse('old-a'))
      await Promise.resolve()
    })
    expect(hrefs).toHaveLength(0)
  })

  test('pending 后关闭 Viewer,原图迟到 → 不保存', async () => {
    const src = '/api/media-signed?t=close'
    const gate = deferred<Response>()
    vi.stubGlobal(
      'fetch',
      vi.fn(() => gate.promise),
    )
    const hrefs = captureAnchorClicks()

    render(<Harness src={src} signPath="/home/agent/close.png" get={async () => src} />)
    fireEvent.click(screen.getByRole('button', { name: '下载' }))
    fireEvent.click(screen.getByRole('button', { name: '关闭预览' }))
    await act(async () => {
      gate.resolve(streamResponse('too-late'))
      await Promise.resolve()
    })
    expect(hrefs).toHaveLength(0)
  })

  test('原图 fetch 失败 → get 一次拿新签名 URL 后走 native fallback', async () => {
    const stale = '/api/media-signed?t=stale-error'
    const fresh = '/api/media-signed?t=fresh-fallback'
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => streamResponse('broken', 500)),
    )
    const get = vi.fn(async () => fresh)
    const hrefs = captureAnchorClicks()

    render(<Harness src={stale} signPath="/home/agent/error.png" get={get} />)
    fireEvent.click(screen.getByRole('button', { name: '下载' }))
    await waitFor(() => expect(hrefs).toHaveLength(1))
    expect(get).toHaveBeenCalledTimes(1)
    expect(hrefs[0]).toContain('t=fresh-fallback')
    expect(hrefs[0]).not.toContain('t=stale-error')
  })

  test('支持双击 2× 缩放、滚轮缩放、拖拽平移与还原胶囊(OCV5-838)', () => {
    render(<Harness submitImageEdit={vi.fn()} />)
    const img = screen.getByAltText('海报')
    const stage = screen.getByTestId('image-viewer-stage')
    const pill = screen.getByTestId('image-viewer-zoom-pill')

    expect(pill).toHaveTextContent('100%')
    expect(pill).not.toHaveTextContent('还原')

    // 双击图片放大至 200%
    fireEvent.doubleClick(img)
    expect(pill).toHaveTextContent('200%')
    expect(pill).toHaveTextContent('还原')
    expect(img.style.transform).toContain('scale(2)')

    // 放大态拖拽平移
    fireEvent.pointerDown(stage, { pointerId: 1, pointerType: 'mouse', button: 0, clientX: 100, clientY: 100 })
    fireEvent.pointerMove(stage, { pointerId: 1, pointerType: 'mouse', clientX: 140, clientY: 125 })
    fireEvent.pointerUp(stage, { pointerId: 1, pointerType: 'mouse' })
    expect(img.style.transform).toContain('translate3d(40px, 25px, 0)')

    // 滚轮继续放大
    fireEvent.wheel(stage, { deltaY: -100 })
    expect(pill).toHaveTextContent('230%')

    // 点击还原胶囊回到 100%
    fireEvent.click(pill)
    expect(pill).toHaveTextContent('100%')
    expect(img.style.transform).toContain('translate3d(0px, 0px, 0) scale(1)')
  })

  test('M-02: 支持双指捏合缩放与 1× 态下滑关闭灯箱', () => {
    const onOpenChange = vi.fn()
    render(<Harness submitImageEdit={vi.fn()} onOpenChange={onOpenChange} />)
    const stage = screen.getByTestId('image-viewer-stage')
    const pill = screen.getByTestId('image-viewer-zoom-pill')

    // 两指按下间距 100px → 张开到 200px → 缩放至 200%
    fireEvent.pointerDown(stage, { pointerId: 1, pointerType: 'touch', clientX: 100, clientY: 200 })
    fireEvent.pointerDown(stage, { pointerId: 2, pointerType: 'touch', clientX: 200, clientY: 200 })
    fireEvent.pointerMove(stage, { pointerId: 2, pointerType: 'touch', clientX: 300, clientY: 200 })
    expect(pill).toHaveTextContent('200%')
    fireEvent.pointerUp(stage, { pointerId: 2, pointerType: 'touch', clientX: 300, clientY: 200 })
    fireEvent.pointerUp(stage, { pointerId: 1, pointerType: 'touch', clientX: 100, clientY: 200 })

    // 还原到 100% 后，单指下滑超过 90px 关闭查看器
    fireEvent.click(pill)
    expect(pill).toHaveTextContent('100%')
    fireEvent.pointerDown(stage, { pointerId: 3, pointerType: 'touch', clientX: 180, clientY: 120 })
    fireEvent.pointerMove(stage, { pointerId: 3, pointerType: 'touch', clientX: 182, clientY: 260 })
    fireEvent.pointerUp(stage, { pointerId: 3, pointerType: 'touch', clientX: 182, clientY: 260 })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
