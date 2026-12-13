// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { SITE_TEMPLATE_IFRAME_SANDBOX } from '../../lib/siteTemplates'
import { SHOWCASE_IFRAME_SANDBOX } from '../../lib/tutorialStudio'
import { loadBeforeAll } from '../../test/moduleLoad'
import { prefetchMarkdownImpl } from '../Markdown'
import { ArtifactPreview } from './ArtifactPreview'
import { DemoShowcase } from './DemoShowcase'
import { DEMO_SCENARIOS, LEGACY_GAME_TRANSCRIPT_SCENARIO } from './demoScripts'

// 预加载懒块 MarkdownImpl，确保向后兼容断言同步就绪。
loadBeforeAll(prefetchMarkdownImpl)

afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

describe('DemoShowcase', () => {
  test('默认首屏渲染 GPU 流体物理可交互 iframe，无自动轮播切走，且 5 大开源旗舰 Tab 全程零示意数据字样', () => {
    vi.useFakeTimers()
    render(<DemoShowcase onTry={() => {}} />)

    expect(DEMO_SCENARIOS).toHaveLength(5)
    expect(DEMO_SCENARIOS.map((s) => s.id)).toEqual([
      'fluid-sim',
      'circle-workspace',
      'shadcn-admin',
      'markmap-studio',
      'underrun',
    ])
    expect(screen.getByRole('button', { name: 'GPU 流体物理' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getByText('精简协同执行轨')).toBeInTheDocument()
    expect(screen.getByText('解算管线选型')).toBeInTheDocument()
    expect(screen.getByText('离线本土重构')).toBeInTheDocument()
    expect(screen.getByText(/开源社区 MIT 标杆实景样板（已本土化离线适配）/)).toBeInTheDocument()

    const sourceLink = screen.getByRole('link', {
      name: 'PavelDoGreat/WebGL-Fluid-Simulation (MIT)',
    })
    expect(sourceLink).toHaveAttribute(
      'href',
      'https://github.com/PavelDoGreat/WebGL-Fluid-Simulation',
    )
    expect(sourceLink).toHaveAttribute('target', '_blank')
    expect(sourceLink).toHaveAttribute('rel', 'noopener noreferrer')

    const iframe = document.querySelector('iframe')
    expect(iframe).not.toBeNull()
    expect(iframe).toHaveAttribute('src', '/tutorials/showcase-works/fluid-sim/index.html')
    expect(iframe).toHaveAttribute('sandbox', SHOWCASE_IFRAME_SANDBOX)
    expect(
      screen.getByText('直接划动激起霓虹流体 · 切换色盘或点随机爆裂 · 展开参数调涡度与辉光'),
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '全屏独立体验 ↗' })).toHaveAttribute(
      'href',
      '/tutorials/showcase-works/fluid-sim/index.html',
    )
    expect(screen.getByRole('link', { name: '源码包 .zip' })).toHaveAttribute(
      'href',
      '/tutorials/showcase-works/fluid-sim/source.zip',
    )

    // 封面垫底加载完成后平滑淡出，不遮挡真实 WebGL 交互
    const cover = document.querySelector('img[src="/tutorials/showcase-works/fluid-sim/cover.png"]')
    expect(cover).not.toBeNull()
    expect(cover?.className).toContain('opacity-100')
    fireEvent.load(iframe!)
    expect(cover?.className).toContain('opacity-0')

    // 长时间停留也绝不自动轮播切走用户正在操作的作品舞台
    act(() => {
      vi.advanceTimersByTime(30_000)
    })
    expect(screen.getByRole('button', { name: 'GPU 流体物理' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )

    // 遍历全部 5 个代表作 Tab，全程严禁出现「动态演示 · 示意数据」且安全沙箱严禁 allow-same-origin / allow-top-navigation
    for (const scenario of DEMO_SCENARIOS) {
      fireEvent.click(screen.getByRole('button', { name: scenario.tab }))
      expect(document.body.textContent).not.toContain('动态演示 · 示意数据')
      expect(screen.getByText(scenario.sourceLabel)).toBeInTheDocument()
      const currentIframe = document.querySelector('iframe')
      expect(currentIframe).not.toBeNull()
      const sandbox = currentIframe?.getAttribute('sandbox') ?? ''
      expect(sandbox).not.toContain('allow-same-origin')
      expect(sandbox).not.toContain('allow-top-navigation')
      if (scenario.sourceRepo && scenario.sourceUrl) {
        const link = screen.getByRole('link', { name: `${scenario.sourceRepo} (MIT)` })
        expect(link).toHaveAttribute('href', scenario.sourceUrl)
        expect(link).toHaveAttribute('target', '_blank')
      }
    }
  })

  test('点击切换 Linear 级工作台、SaaS 经营中台、实时知识图谱与 WebGL 科幻射击时同步更新真实 iframe 与左栏协同步骤', () => {
    render(<DemoShowcase onTry={() => {}} />)

    fireEvent.click(screen.getByRole('button', { name: 'Linear 级工作台' }))
    expect(document.querySelector('iframe')).toHaveAttribute(
      'src',
      '/site-templates/circle-workspace/index.html',
    )
    expect(document.querySelector('iframe')).toHaveAttribute('sandbox', SITE_TEMPLATE_IFRAME_SANDBOX)
    expect(screen.getByText('交互蓝图拆解')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '全屏独立体验 ↗' })).toHaveAttribute(
      'href',
      '/site-templates/circle-workspace/index.html',
    )
    expect(screen.getByRole('link', { name: 'GitHub 开源仓库 ↗' })).toHaveAttribute(
      'href',
      'https://github.com/ln-dev7/circle',
    )

    fireEvent.click(screen.getByRole('button', { name: 'SaaS 经营中台' }))
    expect(document.querySelector('iframe')).toHaveAttribute(
      'src',
      '/site-templates/shadcn-admin/index.html',
    )
    expect(document.querySelector('iframe')).toHaveAttribute('sandbox', SITE_TEMPLATE_IFRAME_SANDBOX)
    expect(screen.getByText('中台结构规划')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'GitHub 开源仓库 ↗' })).toHaveAttribute(
      'href',
      'https://github.com/satnaing/shadcn-admin',
    )

    fireEvent.click(screen.getByRole('button', { name: '实时知识图谱' }))
    expect(document.querySelector('iframe')).toHaveAttribute(
      'src',
      '/tutorials/showcase-works/markmap-studio/index.html',
    )
    expect(document.querySelector('iframe')).toHaveAttribute('sandbox', SITE_TEMPLATE_IFRAME_SANDBOX)
    expect(screen.getByText('解析引擎集成')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '源码包 .zip' })).toHaveAttribute(
      'href',
      '/tutorials/showcase-works/markmap-studio/source.zip',
    )

    fireEvent.click(screen.getByRole('button', { name: 'WebGL 科幻射击' }))
    expect(document.querySelector('iframe')).toHaveAttribute(
      'src',
      '/tutorials/showcase-works/underrun/index.html',
    )
    expect(document.querySelector('iframe')).toHaveAttribute('sandbox', SHOWCASE_IFRAME_SANDBOX)
    expect(screen.getByText('WebGL 引擎对齐')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '源码包 .zip' })).toHaveAttribute(
      'href',
      '/tutorials/showcase-works/underrun/source.zip',
    )
  })

  test('ArtifactPreview 保留对 gallery 多视口实机画廊向后兼容渲染且图片严格不裹在链接中', () => {
    render(<ArtifactPreview artifact={LEGACY_GAME_TRANSCRIPT_SCENARIO.artifact} />)

    expect(screen.getByRole('img')).toHaveAttribute('src', '/demo/wanjie/menu.webp')
    fireEvent.click(screen.getByRole('button', { name: '战斗实机 · 桌面端' }))
    expect(screen.getByRole('img')).toHaveAttribute('src', '/demo/wanjie/battle.webp')
    fireEvent.click(screen.getByRole('button', { name: '缩略预览：竖屏触控 · 移动端' }))
    expect(screen.getByRole('img')).toHaveAttribute('src', '/demo/wanjie/mobile.webp')

    const allDomImages = Array.from(document.querySelectorAll('img'))
    expect(allDomImages.length).toBeGreaterThanOrEqual(4)
    for (const image of allDomImages) {
      expect(image.closest('a')).toBeNull()
      expect(image).not.toHaveAttribute('tabindex')
    }
  })

  test('点击左栏主行动按钮将对应场景的 tryPrompt 传给 onTry，并支持 initialScenarioId 初始化', () => {
    const onTry = vi.fn()
    render(<DemoShowcase onTry={onTry} initialScenarioId="shadcn-admin" />)

    const shadcn = DEMO_SCENARIOS.find((scenario) => scenario.id === 'shadcn-admin')!
    expect(screen.getByRole('button', { name: 'SaaS 经营中台' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )

    fireEvent.click(screen.getByRole('button', { name: shadcn.ctaLabel }))
    expect(onTry).toHaveBeenCalledTimes(1)
    expect(onTry).toHaveBeenLastCalledWith(shadcn.tryPrompt)

    const underrun = DEMO_SCENARIOS.find((scenario) => scenario.id === 'underrun')!
    fireEvent.click(screen.getByRole('button', { name: underrun.tab }))
    fireEvent.click(screen.getByRole('button', { name: underrun.ctaLabel }))
    expect(onTry).toHaveBeenCalledTimes(2)
    expect(onTry).toHaveBeenLastCalledWith(underrun.tryPrompt)
  })

  // L-01 & L-08 无障碍与窄屏渐隐契约
  test('顶栏 .bg-grad-cta 前景走 text-primary-fg，Tab 按钮显式 type=button 且窄屏渐隐含 sm:hidden 与 aria-hidden', () => {
    render(<DemoShowcase onTry={() => {}} />)

    const badge = document.querySelector('.bg-grad-cta')
    expect(badge).not.toBeNull()
    expect(badge?.className).toContain('text-primary-fg')
    expect(badge?.className).not.toMatch(/\btext-white\b/)

    for (const scenario of DEMO_SCENARIOS) {
      expect(screen.getByRole('button', { name: scenario.tab })).toHaveAttribute('type', 'button')
    }
    for (const button of Array.from(document.querySelectorAll('button'))) {
      expect(button).toHaveAttribute('type', 'button')
    }

    const fade = document.querySelector('.bg-gradient-to-l.from-surface')
    expect(fade).not.toBeNull()
    expect(fade?.className).toContain('sm:hidden')
    expect(fade).toHaveAttribute('aria-hidden')
  })
})
