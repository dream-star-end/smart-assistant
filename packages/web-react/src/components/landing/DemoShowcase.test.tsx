// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { SHOWCASE_IFRAME_SANDBOX } from '../../lib/tutorialStudio'
import { loadBeforeAll } from '../../test/moduleLoad'
import { prefetchMarkdownImpl } from '../Markdown'
import { DemoShowcase } from './DemoShowcase'
import { DEMO_SCENARIOS } from './demoScripts'

// 预加载懒块 MarkdownImpl，确保断言真实公开案例的 Markdown 正文同步就绪。
loadBeforeAll(prefetchMarkdownImpl)

afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

describe('DemoShowcase', () => {
  test('默认首屏渲染 3D 交互星球可交互 iframe，无自动轮播切走，且 5 个 Tab 全程零示意数据字样', () => {
    vi.useFakeTimers()
    render(<DemoShowcase onTry={() => {}} />)

    expect(DEMO_SCENARIOS).toHaveLength(5)
    expect(screen.getByRole('button', { name: '3D 交互星球' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getByText('实时 WebGL 交互作品')).toBeInTheDocument()
    expect(screen.getByText('架构设计')).toBeInTheDocument()
    expect(screen.getByText('着色器实现')).toBeInTheDocument()

    const iframe = document.querySelector('iframe')
    expect(iframe).not.toBeNull()
    expect(iframe).toHaveAttribute('src', '/tutorials/showcase-works/planet/index.html')
    expect(iframe).toHaveAttribute('sandbox', SHOWCASE_IFRAME_SANDBOX)
    expect(
      screen.getByText('直接拖拽旋转 · 滑块调太阳角度看昼夜交替 · 点新世界生成大陆'),
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '全屏独立体验 ↗' })).toHaveAttribute(
      'href',
      '/tutorials/showcase-works/planet/index.html',
    )
    expect(screen.getByRole('link', { name: '源码包 .zip' })).toHaveAttribute(
      'href',
      '/tutorials/showcase-works/planet/source.zip',
    )

    // 封面垫底加载完成后平滑淡出，不遮挡真实 WebGL 交互
    const cover = document.querySelector('img[src="/tutorials/showcase-works/planet/cover.png"]')
    expect(cover).not.toBeNull()
    expect(cover?.className).toContain('opacity-100')
    fireEvent.load(iframe!)
    expect(cover?.className).toContain('opacity-0')

    // 长时间停留也绝不自动轮播切走用户正在操作的作品舞台
    act(() => {
      vi.advanceTimersByTime(30_000)
    })
    expect(screen.getByRole('button', { name: '3D 交互星球' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )

    // 遍历全部 5 个代表作 Tab，全程严禁出现「动态演示 · 示意数据」
    for (const scenario of DEMO_SCENARIOS) {
      fireEvent.click(screen.getByRole('button', { name: scenario.tab }))
      expect(document.body.textContent).not.toContain('动态演示 · 示意数据')
      expect(screen.getByText(scenario.sourceLabel)).toBeInTheDocument()
    }
  })

  test('点击切换三体引力实验、交互数据看板、多源比较研报时同步更新真实 iframe 与左栏协同步骤', () => {
    render(<DemoShowcase onTry={() => {}} />)

    fireEvent.click(screen.getByRole('button', { name: '三体引力实验' }))
    expect(document.querySelector('iframe')).toHaveAttribute(
      'src',
      '/tutorials/showcase-works/gravity/index.html',
    )
    expect(document.querySelector('iframe')).toHaveAttribute('sandbox', SHOWCASE_IFRAME_SANDBOX)
    expect(screen.getByText('物理建模')).toBeInTheDocument()
    expect(screen.getByText(/速度 Verlet 固定步长实时解算/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '源码包 .zip' })).toHaveAttribute(
      'href',
      '/tutorials/showcase-works/gravity/source.zip',
    )

    fireEvent.click(screen.getByRole('button', { name: '交互数据看板' }))
    expect(document.querySelector('iframe')).toHaveAttribute(
      'src',
      '/tutorials/cases/research-bike-demand/showcase/dashboard.html',
    )
    expect(screen.getByText('口径对账')).toBeInTheDocument()
    expect(screen.getByText('交叉核验识别 165 个未记录小时、严守缺失不补零')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '独立打开看板 ↗' })).toHaveAttribute(
      'href',
      '/tutorials/cases/research-bike-demand/showcase/dashboard.html',
    )
    expect(screen.getByRole('link', { name: '下载可复算 CSV' })).toHaveAttribute(
      'href',
      '/tutorials/cases/research-bike-demand/showcase/derived.csv',
    )

    fireEvent.click(screen.getByRole('button', { name: '多源比较研报' }))
    expect(document.querySelector('iframe')).toHaveAttribute(
      'src',
      '/tutorials/cases/general-public-data-brief/showcase/dashboard.html',
    )
    expect(screen.getByText('同口径对齐')).toBeInTheDocument()
    expect(screen.getByText(/World Bank 3 项核心发展指标 JSON/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '独立打开简报 ↗' })).toHaveAttribute(
      'href',
      '/tutorials/cases/general-public-data-brief/showcase/dashboard.html',
    )
    expect(screen.getByRole('link', { name: '阅读完整报告 ↗' })).toHaveAttribute(
      'href',
      '/tutorials/cases/general-public-data-brief/showcase/report.md',
    )
  })

  test('点击全栈游戏发布完整展示两轮 81 次工具调用结构与 3 张实机截图切换，严格不暴露游玩地址或外链', () => {
    render(<DemoShowcase onTry={() => {}} />)

    fireEvent.click(screen.getByRole('button', { name: '全栈游戏发布' }))

    expect(screen.getByText('真实公开案例 · 81 次工具调用')).toBeInTheDocument()
    expect(screen.getByText('真实公开案例')).toBeInTheDocument()
    expect(screen.getByText(/保留两轮结构和非地址正文/)).toBeInTheDocument()
    expect(screen.getByText(/第 1 轮 · 用户/)).toBeInTheDocument()
    expect(screen.getByText(/把当前项目已有内容清空下/)).toBeInTheDocument()
    expect(screen.getByText('第一轮 · 从零开发到完整实测')).toBeInTheDocument()
    expect(screen.getByText('生产记录 · 61 次工具调用')).toBeInTheDocument()
    expect(screen.getByText(/3 种本命传承、3 档难度/)).toBeInTheDocument()
    expect(screen.getByText(/npm run dev/)).toBeInTheDocument()
    expect(screen.getByText(/第 2 轮 · 用户/)).toBeInTheDocument()
    expect(screen.getByText('我要公网可访问游玩')).toBeInTheDocument()
    expect(screen.getByText('第二轮 · 从已完成项目到公网可玩')).toBeInTheDocument()
    expect(screen.getByText('生产记录 · 20 次工具调用')).toBeInTheDocument()
    expect(screen.getByText(/已公网发布并验证可正常进入游戏/)).toBeInTheDocument()

    // 隐私与脱敏红线
    expect(document.body.textContent).not.toContain('dream-star-end')
    expect(screen.queryByRole('link', { name: /立即游玩/ })).toBeNull()
    expect(document.querySelectorAll('a')).toHaveLength(0)

    // 多视口实机画廊检视器：主舞台图 + 顶部切换钮 + 底部缩略卡联动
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

    // 轮次筛选可单独检视第 2 轮并切回全部两轮
    fireEvent.click(screen.getByRole('button', { name: '第 2 轮 · 公网发布' }))
    expect(screen.queryByText('第一轮 · 从零开发到完整实测')).toBeNull()
    expect(screen.getByText('第二轮 · 从已完成项目到公网可玩')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '全部两轮' }))
    expect(screen.getByText('第一轮 · 从零开发到完整实测')).toBeInTheDocument()
  })

  test('点击左栏主行动按钮将对应场景的 tryPrompt 传给 onTry，并支持 initialScenarioId 初始化', () => {
    const onTry = vi.fn()
    render(<DemoShowcase onTry={onTry} initialScenarioId="gravity" />)

    const gravity = DEMO_SCENARIOS.find((scenario) => scenario.id === 'gravity')!
    expect(screen.getByRole('button', { name: '三体引力实验' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )

    fireEvent.click(screen.getByRole('button', { name: gravity.ctaLabel }))
    expect(onTry).toHaveBeenCalledTimes(1)
    expect(onTry).toHaveBeenLastCalledWith(gravity.tryPrompt)

    const game = DEMO_SCENARIOS.find((scenario) => scenario.id === 'game')!
    fireEvent.click(screen.getByRole('button', { name: game.tab }))
    fireEvent.click(screen.getByRole('button', { name: game.ctaLabel }))
    expect(onTry).toHaveBeenCalledTimes(2)
    expect(onTry).toHaveBeenLastCalledWith(game.tryPrompt)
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
