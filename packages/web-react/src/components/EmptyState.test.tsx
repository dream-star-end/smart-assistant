import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type Agent, MAIN_AGENT } from '../lib/agents'
import { EmptyState, greetingFor, greetingName } from './EmptyState'

afterEach(cleanup)

const AGENT: Agent = {
  id: 'main',
  name: '全能助手',
  description: '写邮件、做规划、查资料。',
  starters: ['帮我规划一次旅行', '把这段话改得更礼貌', '解释量子纠缠', '压缩周报'],
  isDefault: true,
  installed: true,
  ready: true,
}

describe('EmptyState first-task starters', () => {
  it('shows useful starters and only asks the composer to prefill the chosen text', () => {
    const onPrefill = vi.fn()
    render(<EmptyState agent={MAIN_AGENT} onPrefill={onPrefill} onChangeAgent={() => {}} />)

    expect(MAIN_AGENT.starters).toHaveLength(3)
    for (const starter of MAIN_AGENT.starters ?? []) {
      expect(screen.getByRole('button', { name: starter })).toBeInTheDocument()
    }

    fireEvent.click(screen.getByRole('button', { name: MAIN_AGENT.starters![0] }))
    expect(onPrefill).toHaveBeenCalledOnce()
    expect(onPrefill).toHaveBeenCalledWith(MAIN_AGENT.starters![0])
  })

  it('无 starters 时渲染 2 张兜底卡', () => {
    render(
      <EmptyState
        agent={{ ...MAIN_AGENT, id: 'custom', starters: [] }}
        onPrefill={() => {}}
        onChangeAgent={() => {}}
      />,
    )
    expect(screen.getByRole('button', { name: '帮我把下面这段内容整理成要点' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '用一句话说明你能帮我做什么' })).toBeInTheDocument()
  })
})

describe('EmptyState(空会话欢迎页,shell 审计 S-09 / S-10 / S-15)', () => {
  it('标题是 h2,不与 App 的 sr-only h1 抢文档大纲', () => {
    render(<EmptyState agent={AGENT} onPrefill={() => {}} onChangeAgent={() => {}} />)
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull()
    expect(screen.getByRole('heading', { level: 2, name: '全能助手' })).toBeInTheDocument()
  })

  it('起步语卡片显式 type=button,点击回填', () => {
    const onPrefill = vi.fn()
    render(<EmptyState agent={AGENT} onPrefill={onPrefill} onChangeAgent={() => {}} />)
    const card = screen.getByRole('button', { name: '帮我规划一次旅行' })
    expect(card).toHaveAttribute('type', 'button')
    fireEvent.click(card)
    expect(onPrefill).toHaveBeenCalledWith('帮我规划一次旅行')
  })

  it('「为这次会话设定目标」走 Button 原语:触屏下有 44px 命中兜底', () => {
    const onOpenGoal = vi.fn()
    render(
      <EmptyState
        agent={AGENT}
        onPrefill={() => {}}
        onChangeAgent={() => {}}
        onOpenGoal={onOpenGoal}
      />,
    )
    const goal = screen.getByRole('button', { name: '为这次会话设定目标' })
    expect(goal.className).toContain('[@media(hover:none)]:min-h-11')
    fireEvent.click(goal)
    expect(onOpenGoal).toHaveBeenCalledTimes(1)
  })

  it('不传 onOpenGoal 时不渲染目标入口', () => {
    render(<EmptyState agent={AGENT} onPrefill={() => {}} onChangeAgent={() => {}} />)
    expect(screen.queryByRole('button', { name: '为这次会话设定目标' })).toBeNull()
  })
})

describe('EmptyState 问候(OCV5-342)', () => {
  it('有用户名时标题是按时段的问候，副标题点出当前智能体', () => {
    render(
      <EmptyState
        agent={AGENT}
        userName="Alice"
        now={new Date(2026, 9, 8, 15, 0)}
        onPrefill={() => {}}
        onChangeAgent={() => {}}
      />,
    )
    expect(screen.getByRole('heading', { level: 2, name: '下午好，Alice' })).toBeInTheDocument()
    expect(screen.getByText('今天想让全能助手帮你完成什么？')).toBeInTheDocument()
    // 智能体身份与切换入口仍在
    expect(screen.getByText('全能助手')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '换一个智能体' })).toBeInTheDocument()
  })

  it('没有用户名时回落为智能体名 + 描述', () => {
    render(<EmptyState agent={AGENT} userName="  " onPrefill={() => {}} onChangeAgent={() => {}} />)
    expect(screen.getByRole('heading', { level: 2, name: '全能助手' })).toBeInTheDocument()
    expect(screen.getByText('写邮件、做规划、查资料。')).toBeInTheDocument()
  })

  it('时段划分', () => {
    const at = (h: number) => greetingFor(new Date(2026, 0, 1, h, 30))
    expect(at(3)).toBe('夜深了')
    expect(at(7)).toBe('上午好')
    expect(at(12)).toBe('中午好')
    expect(at(16)).toBe('下午好')
    expect(at(20)).toBe('晚上好')
    expect(at(23)).toBe('夜深了')
  })

  it('邮箱 / 「用户」兜底名不进问候', () => {
    expect(greetingName({ displayName: 'Alice', email: 'a@b.com' })).toBe('Alice')
    expect(greetingName({ displayName: 'a@b.com', email: 'a@b.com' })).toBeUndefined()
    expect(greetingName({ displayName: '用户' })).toBeUndefined()
    expect(greetingName({ displayName: ' ' })).toBeUndefined()
    expect(greetingName(null)).toBeUndefined()
  })
})

describe('EmptyState 去 AI 味视觉契约（OCV5-967 / Wave A2）', () => {
  it('不渲染发光光球、漂浮/呼吸光晕、扫光或彩虹多色图标卡', () => {
    const { container } = render(
      <EmptyState agent={AGENT} userName="Alice" onPrefill={() => {}} onChangeAgent={() => {}} />,
    )
    expect(container.querySelector('.oc-home-glow')).toBeNull()
    expect(container.querySelector('.oc-float-gentle')).toBeNull()
    expect(container.querySelector('.oc-breathe-aura')).toBeNull()
    expect(container.querySelector('.oc-shimmer-sheen')).toBeNull()
    expect(container.querySelector('.oc-icon-badge-info, .oc-icon-badge-warning, .oc-icon-badge-success')).toBeNull()
  })

  it('Manus 2.0 起步方卡保持 min-h-[112px] rounded-xl p-4 与衬线大标比例', () => {
    render(
      <EmptyState
        agent={{
          ...AGENT,
          starters: ['建一个网站', '写份研究报告', '做一份演示文稿', '规划一次旅行'],
        }}
        userName="Alice"
        onPrefill={() => {}}
        onChangeAgent={() => {}}
      />,
    )
    const heading = screen.getByRole('heading', { level: 2 })
    expect(heading).toHaveClass('oc-home-title')
    const websiteCard = screen.getByRole('button', { name: '建一个网站' })
    expect(websiteCard).toHaveClass('oc-manus-starter-card', 'min-h-[112px]', 'rounded-xl', 'p-4')
    const reportCard = screen.getByRole('button', { name: '写份研究报告' })
    expect(reportCard).toHaveClass('oc-manus-starter-card', 'min-h-[112px]', 'rounded-xl', 'p-4')
  })

  it('OCV5-997: 5 张起步卡放宽至 max-w-4xl md:grid-cols-3 lg:grid-cols-5，且移动端首屏可见前 3 张卡', () => {
    render(
      <EmptyState
        agent={{
          ...AGENT,
          starters: ['卡一', '卡二', '卡三', '卡四', '卡五'],
        }}
        userName="Alice"
        onPrefill={() => {}}
        onChangeAgent={() => {}}
      />,
    )
    const grid = screen.getByTestId('empty-state-starter-grid')
    expect(grid.className).toContain('max-w-4xl')
    expect(grid.className).toContain('sm:grid-cols-2')
    expect(grid.className).toContain('md:grid-cols-3')
    expect(grid.className).toContain('lg:grid-cols-5')
    expect(grid.className).not.toContain('md:grid-cols-5')

    // 前 3 张在移动端不被 hidden，仅第 4/5 张在 md 前折叠
    expect(screen.getByRole('button', { name: '卡一' }).className).not.toContain('hidden')
    expect(screen.getByRole('button', { name: '卡二' }).className).not.toContain('hidden')
    expect(screen.getByRole('button', { name: '卡三' }).className).not.toContain('hidden')
    expect(screen.getByRole('button', { name: '卡四' }).className).toContain('hidden md:flex')
    expect(screen.getByRole('button', { name: '卡五' }).className).toContain('hidden md:flex')
    // 移动端收紧卡片高度与内边距以适配 390×844 首屏
    expect(screen.getByRole('button', { name: '卡三' }).className).toContain('max-sm:min-h-[72px]')
    expect(screen.getByRole('button', { name: '卡三' }).className).toContain('max-sm:p-3')
  })
})
