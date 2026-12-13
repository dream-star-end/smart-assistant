// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { api } from '../lib/api'
import { BRAND } from '../lib/brand'
import { loadBeforeAll } from '../test/moduleLoad'
import { LANDING_PROMPT_MAX, Landing } from './Landing'
import { prefetchMarkdownImpl } from './Markdown'

// 断言渲染后的 Markdown 正文要等懒加载的 MarkdownImpl;先在用例窗口外取好(src/test/moduleLoad.ts)。
loadBeforeAll(prefetchMarkdownImpl)

const base = { theme: 'light' as const, onCycleTheme: () => {}, onCreateOrg: () => {} }

// 品牌配置是可变的单例对象:页脚用例临时改 icp / contactEmail,用完复原。
const brandSnapshot = { ...BRAND }
type BrandWithContact = typeof BRAND & { contactEmail?: string }

beforeEach(() => {
  vi.spyOn(api, 'listOrgPlansPublic').mockResolvedValue([])
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  Object.assign(BRAND, brandSnapshot)
  ;(BRAND as BrandWithContact).contactEmail = undefined
  window.history.replaceState({}, '', '/')
})

describe('从简 Landing 两屏核心架构（OCV5-1179）', () => {
  test('整页收敛为首屏旗舰 Hero、第二屏真成品舞台、轻量团队条与合规页脚，移除 8 大冗余区块', () => {
    render(<Landing {...base} onStart={() => {}} onLogin={() => {}} />)

    expect(screen.getByTestId('landing-hero-container')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '让复杂，从简。' })).toBeInTheDocument()
    expect(screen.getAllByLabelText('从简 · Clarvy').length).toBeGreaterThan(0)
    expect(screen.getByText('全能 Agent 工作台 · 旗舰多模型协同')).toBeInTheDocument()
    expect(
      screen.getByText(/把目标像派活一样说出来。从简自动拆解步骤、调度旗舰模型与领域专家持续执行/),
    ).toBeInTheDocument()

    // 4 项精炼背书与向下引导锚点
    for (const pillar of [
      '旗舰多模型自动调度',
      '长程数十步自主闭环',
      '执行过程透明可查',
      '真网页与文件直出',
    ]) {
      expect(screen.getByText(pillar)).toBeInTheDocument()
    }
    expect(screen.getByRole('link', { name: /直接体验真实交付物/ })).toHaveAttribute(
      'href',
      '#demo',
    )

    // 第二屏真成品舞台眉栏与案例展厅入口
    const demoSection = document.getElementById('demo')
    expect(demoSection).not.toBeNull()
    expect(within(demoSection!).getByText('clarvy · live deliverables')).toBeInTheDocument()
    expect(within(demoSection!).getByText('可交互真成品舞台 · 即点即试')).toBeInTheDocument()
    expect(within(demoSection!).getByText('5 大 GitHub MIT 开源标杆实景样板')).toBeInTheDocument()
    expect(within(demoSection!).getByRole('link', { name: /浏览全部案例展厅/ })).toHaveAttribute(
      'href',
      '/?panel=help',
    )

    // 轻量团队条与页脚存在
    expect(document.getElementById('enterprise')).not.toBeNull()
    expect(document.querySelector('footer')).not.toBeNull()

    // 8 大冗余区块与旧玩具文案彻底移除
    for (const removedId of [
      'tutorials',
      'workflow',
      'capabilities',
      'scenarios',
      'agents',
      'faq',
    ]) {
      expect(document.getElementById(removedId)).toBeNull()
    }
    expect(screen.queryByRole('region', { name: '从简能交付的成果' })).toBeNull()
    expect(document.querySelector('.cj-marquee')).toBeNull()
    expect(document.body.textContent).not.toContain('贪吃蛇')
    expect(document.body.textContent).not.toContain('Aurora')
  })

  test('导航登录与两处「免费开始」主行动按钮分别触发对应入口，且无虚假承诺文案', () => {
    const onStart = vi.fn()
    const onLogin = vi.fn()
    render(<Landing {...base} onStart={onStart} onLogin={onLogin} />)

    fireEvent.click(screen.getByRole('button', { name: '登录' }))
    expect(onLogin).toHaveBeenCalledTimes(1)

    // 顶栏与 Hero 输入框共两处「免费开始」主 CTA(末屏冗余大横幅 CTA 已移除)
    const primaryCtas = screen.getAllByRole('button', { name: '免费开始' })
    expect(primaryCtas).toHaveLength(2)
    for (const cta of primaryCtas) fireEvent.click(cta)
    expect(onStart).toHaveBeenCalledTimes(2)

    const text = document.body.textContent ?? ''
    expect(text).not.toContain('开始使用从简')
    expect(text).not.toContain('免费开始使用')
    expect(text).not.toContain('浏览智能体市场')
  })

  test('折叠菜单：打开后列出三项真实入口，点链接或按 Esc 收起并把焦点归还菜单按钮', () => {
    window.history.replaceState({}, '', '/?utm_source=atelier')
    render(<Landing {...base} onStart={() => {}} onLogin={() => {}} />)

    const toggle = screen.getByRole('button', { name: '打开导航' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle).not.toHaveAttribute('aria-controls')
    expect(document.getElementById('landing-mobile-nav')).toBeNull()

    fireEvent.click(toggle)
    const menu = document.getElementById('landing-mobile-nav')
    expect(menu).not.toBeNull()
    expect(screen.getByRole('button', { name: '收起导航' })).toHaveAttribute(
      'aria-expanded',
      'true',
    )
    expect(screen.getByRole('button', { name: '收起导航' })).toHaveAttribute(
      'aria-controls',
      'landing-mobile-nav',
    )
    const links = Array.from(menu?.querySelectorAll('a') ?? [])
    expect(links.map((a) => a.getAttribute('href'))).toEqual([
      '#demo',
      '/?utm_source=atelier&panel=help',
      '#enterprise',
    ])
    expect(links.map((a) => a.textContent)).toEqual(['作品舞台', '案例展厅', '团队版'])
    for (const link of links) {
      expect(link.className).toContain('min-h-11')
    }

    fireEvent.click(links[0])
    expect(document.getElementById('landing-mobile-nav')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '打开导航' }))
    expect(document.getElementById('landing-mobile-nav')).not.toBeNull()
    // a11y-B landing#1:焦点停在菜单链接上按 Esc,<nav> 卸载后焦点回到菜单按钮,不掉到 body。
    const firstLink = document.getElementById('landing-mobile-nav')?.querySelector('a')
    firstLink?.focus()
    expect(document.activeElement).toBe(firstLink)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(document.getElementById('landing-mobile-nav')).toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '打开导航' }))
    expect(screen.getByRole('button', { name: '打开导航' })).not.toHaveAttribute('aria-controls')
  })

  test('桌面导航与折叠菜单共用同一组三项链接', () => {
    render(<Landing {...base} onStart={() => {}} onLogin={() => {}} />)
    const desktopNav = screen.getByRole('navigation', { name: '首页导航' })
    const desktopLinks = Array.from(desktopNav.querySelectorAll('a')).map((a) => ({
      href: a.getAttribute('href'),
      label: a.textContent,
    }))
    expect(desktopLinks).toEqual([
      { href: '#demo', label: '作品舞台' },
      { href: '/?panel=help', label: '案例展厅' },
      { href: '#enterprise', label: '团队版' },
    ])

    fireEvent.click(screen.getByRole('button', { name: '打开导航' }))
    const mobileLinks = Array.from(
      document.getElementById('landing-mobile-nav')?.querySelectorAll('a') ?? [],
    ).map((a) => ({
      href: a.getAttribute('href'),
      label: a.textContent,
    }))
    expect(mobileLinks).toEqual(desktopLinks)
  })

  test('主题切换仍在，包裹层只在 md 起显示并提示影响登录后的界面', () => {
    render(<Landing {...base} onStart={() => {}} onLogin={() => {}} />)
    const toggle = screen.getByRole('button', { name: /切换主题/ })
    expect(toggle.parentElement?.className).toContain('hidden')
    expect(toggle.parentElement?.className).toContain('md:block')
    expect(toggle.getAttribute('title')).toContain('影响登录后的界面')
  })
})

describe('从简 Landing 英雄区输入框与旗舰示例', () => {
  const heroSubmit = () => {
    const input = screen.getByLabelText('描述你想完成的任务')
    const form = input.closest('form')
    if (!form) throw new Error('hero prompt form missing')
    return within(form).getByRole('button', { name: '免费开始' })
  }

  test('写下任务后「免费开始」把 trim 后的原文交给 onStart', () => {
    const onStart = vi.fn()
    render(<Landing {...base} onStart={onStart} onLogin={() => {}} />)
    const input = screen.getByLabelText('描述你想完成的任务')
    expect(input).toHaveAttribute('id', 'landing-prompt')
    fireEvent.change(input, {
      target: { value: '  帮我做一份竞品分析  ' },
    })
    fireEvent.click(heroSubmit())
    expect(onStart).toHaveBeenCalledWith('帮我做一份竞品分析')
  })

  test('空输入框提交等同普通「免费开始」（传 undefined，不带空串）', () => {
    const onStart = vi.fn()
    render(<Landing {...base} onStart={onStart} onLogin={() => {}} />)
    fireEvent.change(screen.getByLabelText('描述你想完成的任务'), { target: { value: '   ' } })
    fireEvent.click(heroSubmit())
    expect(onStart).toHaveBeenCalledTimes(1)
    expect(onStart.mock.calls[0][0]).toBeUndefined()
  })

  test('Enter 提交；Shift+Enter 与输入法组字中的 Enter 不提交', () => {
    const onStart = vi.fn()
    render(<Landing {...base} onStart={onStart} onLogin={() => {}} />)
    const input = screen.getByLabelText('描述你想完成的任务')
    fireEvent.change(input, { target: { value: '写一份季度经营简报' } })
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })
    expect(onStart).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onStart).toHaveBeenCalledWith('写一份季度经营简报')
  })

  test('5 枚旗舰高价值示例胶囊只填入输入框并聚焦，不直接提交，且彻底剔除贪吃蛇小游戏', () => {
    const onStart = vi.fn()
    render(<Landing {...base} onStart={onStart} onLogin={() => {}} />)

    const examplesGroup = screen.getByLabelText('任务示例')
    const buttons = within(examplesGroup).getAllByRole('button')
    expect(buttons.map((b) => b.textContent)).toEqual([
      'GPU 流体网页',
      '研发协作台',
      'SaaS 经营中台',
      '实时知识图谱',
      'WebGL 科幻游戏',
    ])
    expect(screen.queryByRole('button', { name: '做小游戏' })).toBeNull()

    fireEvent.click(within(examplesGroup).getByRole('button', { name: 'GPU 流体网页' }))
    const input = screen.getByLabelText('描述你想完成的任务') as HTMLTextAreaElement
    expect(input.value).toBe(
      '打造一个实时 WebGL GPU 流体物理交互网页：划动屏幕激起霓虹流体，支持切换色盘、随机爆裂与参数面板，零外部依赖交付。',
    )
    expect(document.activeElement).toBe(input)

    fireEvent.click(within(examplesGroup).getByRole('button', { name: 'SaaS 经营中台' }))
    expect(input.value).toContain('构建一个现代 SaaS 经营数据中台')
    expect(document.activeElement).toBe(input)
    expect(onStart).not.toHaveBeenCalled()
  })

  test('输入框限长，超长任务截断到 LANDING_PROMPT_MAX', () => {
    const onStart = vi.fn()
    render(<Landing {...base} onStart={onStart} onLogin={() => {}} />)
    const input = screen.getByLabelText('描述你想完成的任务')
    expect(input).toHaveAttribute('maxLength', String(LANDING_PROMPT_MAX))
    fireEvent.change(input, { target: { value: 'x'.repeat(LANDING_PROMPT_MAX + 50) } })
    fireEvent.click(heroSubmit())
    expect(onStart.mock.calls[0][0]).toHaveLength(LANDING_PROMPT_MAX)
  })
})

describe('从简轻量团队版入口条（#enterprise）', () => {
  test('单行横幅呈现团队与企业主张及 4 枚能力标签，不含虚假折扣字样', () => {
    render(<Landing {...base} onStart={() => {}} onLogin={() => {}} />)
    const section = document.getElementById('enterprise')
    expect(section).not.toBeNull()

    expect(within(section!).getByText('团队与企业')).toBeInTheDocument()
    expect(
      within(section!).getByRole('heading', { name: '一个人用得顺手，一支团队也管得清楚' }),
    ).toBeInTheDocument()
    for (const tag of ['共享积分池', '成员与角色', '用量与发票', '组织级管理']) {
      expect(within(section!).getByText(tag)).toBeInTheDocument()
    }
    expect(screen.queryByText(/折扣|优惠|9\s*折/)).toBeNull()
  })

  test('公开档位不可用时不写死兜底价，只显示按席位计费说明', async () => {
    vi.spyOn(api, 'listOrgPlansPublic').mockRejectedValue(new Error('offline'))
    render(<Landing {...base} onStart={() => {}} onLogin={() => {}} />)
    expect(await screen.findByText('按席位计费，随需加席')).toBeInTheDocument()
    await waitFor(() => expect(api.listOrgPlansPublic).toHaveBeenCalled())
    expect(screen.queryByText(/¥\s*\d+\/席起/)).toBeNull()
  })

  test('公开档位为空列表时同样不展示价格', async () => {
    render(<Landing {...base} onStart={() => {}} onLogin={() => {}} />)
    await waitFor(() => expect(api.listOrgPlansPublic).toHaveBeenCalled())
    expect(screen.getByText('按席位计费，随需加席')).toBeInTheDocument()
    expect(screen.queryByText(/¥\s*\d+\/席起/)).toBeNull()
  })

  test('公开档位可用时展示真实最低每席价与随需加席', async () => {
    vi.spyOn(api, 'listOrgPlansPublic').mockResolvedValue([
      {
        code: 'org-pro',
        name: '企业·专业',
        seatPriceCents: '9800',
        perSeatCredits: '0',
        minSeats: 3,
        periodDays: 30,
      },
      {
        code: 'org-max',
        name: '企业·旗舰',
        seatPriceCents: '29800',
        perSeatCredits: '0',
        minSeats: 3,
        periodDays: 30,
      },
    ])
    render(<Landing {...base} onStart={() => {}} onLogin={() => {}} />)
    expect(await screen.findByText('¥98/席起')).toBeInTheDocument()
    expect(screen.getByText('随需加席')).toBeInTheDocument()
  })

  test('创建组织按钮触发 onCreateOrg', () => {
    const onCreateOrg = vi.fn()
    render(<Landing {...base} onStart={() => {}} onLogin={() => {}} onCreateOrg={onCreateOrg} />)
    fireEvent.click(screen.getByRole('button', { name: /创建组织/ }))
    expect(onCreateOrg).toHaveBeenCalledTimes(1)
  })
})

describe('从简 Landing 合规页脚', () => {
  test('产品列更新为作品舞台、案例展厅、团队版，剔除已删的 #capabilities 死链', () => {
    render(<Landing {...base} onStart={() => {}} onLogin={() => {}} />)
    const footer = document.querySelector('footer')
    expect(footer).not.toBeNull()

    expect(within(footer!).getByRole('link', { name: '作品舞台' })).toHaveAttribute('href', '#demo')
    expect(within(footer!).getByRole('link', { name: '案例展厅' })).toHaveAttribute(
      'href',
      '/?panel=help',
    )
    expect(within(footer!).getByRole('link', { name: '团队版' })).toHaveAttribute(
      'href',
      '#enterprise',
    )
    expect(within(footer!).getByRole('link', { name: '用户协议' })).toHaveAttribute(
      'href',
      '/terms',
    )
    expect(within(footer!).getByRole('link', { name: '隐私政策' })).toHaveAttribute(
      'href',
      '/privacy',
    )
    expect(footer!.querySelector('a[href="#capabilities"]')).toBeNull()
  })

  test('备案号未就位时不渲染占位文案', () => {
    BRAND.icp = '备案信息更新中'
    render(<Landing {...base} onStart={() => {}} onLogin={() => {}} />)
    expect(document.body.textContent).not.toContain('备案信息更新中')
    expect(screen.queryByRole('link', { name: /备/ })).toBeNull()
  })

  test('真实备案号渲染为工信部备案系统外链', () => {
    render(<Landing {...base} onStart={() => {}} onLogin={() => {}} />)
    const link = screen.getByRole('link', { name: '赣ICP备2026024567号-1' })
    expect(link).toHaveAttribute('href', 'https://beian.miit.gov.cn/')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noreferrer')
  })

  test('无联系邮箱时不渲染「联系合作」；有邮箱时渲染 mailto 链接', () => {
    render(<Landing {...base} onStart={() => {}} onLogin={() => {}} />)
    expect(screen.queryByText('联系合作')).toBeNull()
    cleanup()
    ;(BRAND as BrandWithContact).contactEmail = 'hello@example.com'
    render(<Landing {...base} onStart={() => {}} onLogin={() => {}} />)
    expect(screen.getByRole('link', { name: '联系合作' })).toHaveAttribute(
      'href',
      'mailto:hello@example.com',
    )
  })

  test('页脚展示官方微信公众号扫码关注卡片', () => {
    render(<Landing {...base} onStart={() => {}} onLogin={() => {}} />)
    expect(screen.getByTestId('landing-wechat-follow')).toBeInTheDocument()
    expect(screen.getByText(BRAND.wechatMp.name)).toBeInTheDocument()
    expect(screen.getByAltText(`${BRAND.wechatMp.name}微信公众号二维码`)).toHaveAttribute(
      'src',
      BRAND.wechatMp.qrSrc,
    )
  })
})
