import '../styles/landing.css'
import {
  ArrowRight,
  ArrowUp,
  ArrowUpRight,
  Building2,
  Check,
  Gamepad2,
  Layers3,
  LayoutDashboard,
  Menu,
  Network,
  ReceiptText,
  ShieldCheck,
  Sparkles,
  Users,
  Waves,
  X,
} from 'lucide-react'
import { type FormEvent, type KeyboardEvent, useEffect, useRef, useState } from 'react'
import { tutorialHref } from '../hooks/useAppRoute'
import type { Theme } from '../hooks/useTheme'
import { api } from '../lib/api'
import { BRAND } from '../lib/brand'
import { filedIcp } from '../lib/legal'
import { minSeatPriceYuan } from '../lib/orgBilling'
import { BrandMark } from './BrandMark'
import { ThemeToggle } from './ThemeToggle'
import { WechatLandingFooterCard } from './WechatFollowCard'
import { DesktopDownloadLink } from './DesktopDownloadLink'
import { DemoShowcase } from './landing/DemoShowcase'
import { Button, IconButton, buttonVariants } from './ui'

/** 首页写下的任务最多带多长进工作区(防止把整篇粘贴塞进 sessionStorage)。 */
export const LANDING_PROMPT_MAX = 2000

/** 生成保留当前查询参数与哈希的案例展厅深链(SSR/非浏览器环境安全回落)。 */
function resolveGalleryHref(): string {
  return tutorialHref(
    typeof window !== 'undefined' ? window.location : { pathname: '/', search: '', hash: '' },
  )
}

/**
 * 「联系合作」只在品牌配置给了联系邮箱时渲染成 mailto 链接;没有就整项不出现 ——
 * 一个点了没反应的"链接"比没有更伤可信度。字段归 shell 的 brand.ts,这里只做前向兼容读取。
 */
function brandContactEmail(): string | undefined {
  const email = (BRAND as typeof BRAND & { contactEmail?: string }).contactEmail?.trim()
  return email || undefined
}

function Logo({ compact = false }: { compact?: boolean }) {
  return (
    <div className="flex items-center gap-2.5" aria-label={`${BRAND.name} · ${BRAND.nameEn}`}>
      <BrandMark className={compact ? 'size-8' : 'size-8.5'} />
      <span className="flex flex-col leading-none">
        <span
          className={`font-semibold tracking-[-0.015em] text-fg ${compact ? 'text-[17px]' : 'text-[18px]'}`}
        >
          {BRAND.name}
        </span>
        <span className="mt-1 text-[10px] font-medium uppercase tracking-[0.18em] text-faint">
          {BRAND.nameEn}
        </span>
      </span>
    </div>
  )
}

/** 英雄区输入框下的旗舰示例:点一下只把整句填进输入框并聚焦,不直接提交 —— 用户还能改成自己的版本。 */
const HERO_EXAMPLES = [
  {
    icon: Waves,
    label: 'GPU 流体网页',
    prompt:
      '打造一个实时 WebGL GPU 流体物理交互网页：划动屏幕激起霓虹流体，支持切换色盘、随机爆裂与参数面板，零外部依赖交付。',
  },
  {
    icon: Layers3,
    label: '研发协作台',
    prompt:
      '参考 Linear 风格打造一个高信噪比研发协作工作台：支持看板跨列拖拽、列表视图切换、多维筛选与右侧议题详情抽屉。',
  },
  {
    icon: LayoutDashboard,
    label: 'SaaS 经营中台',
    prompt:
      '构建一个现代 SaaS 经营数据中台：含核心营收 KPI、趋势图表、客户订单检索分页、详情抽屉、明暗主题与快捷指令。',
  },
  {
    icon: Network,
    label: '实时知识图谱',
    prompt:
      '做一个实时 Markdown 知识图谱工作台：左侧编写大纲或切换模板，右侧即时生成可缩放折叠导图并支持一键导出 SVG。',
  },
  {
    icon: Gamepad2,
    label: 'WebGL 科幻游戏',
    prompt:
      '从零开发一个带实时动态光影与程序化合成音效的 WebGL 科幻射击游戏：支持键鼠与触控操作，完成实测并交付源码。',
  },
] as const

const HERO_PILLARS = [
  '旗舰多模型自动调度',
  '长程数十步自主闭环',
  '执行过程透明可查',
  '真网页与文件直出',
] as const

const ENTERPRISE_CAPABILITIES = [
  { icon: Layers3, label: '共享积分池' },
  { icon: Users, label: '成员与角色' },
  { icon: ReceiptText, label: '用量与发票' },
  { icon: ShieldCheck, label: '组织级管理' },
] as const

/**
 * 英雄区的任务输入框(prompt-first):写下目标 → 「免费开始」把这句话带进注册 / 登录,
 * 进入工作区后预填进输入框(不自动发送,见 App 的 oc_v5_pending_case 消费)。
 * Enter 提交、Shift+Enter 换行;输入法组字中的 Enter 只是选词,不提交。
 */
function HeroPrompt({ onStart }: { onStart: (prompt?: string) => void }) {
  const [text, setText] = useState('')
  const [placeholderIdx, setPlaceholderIdx] = useState(0)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    // 占位文案轮播只在输入框为空时才有意义;减少动效偏好下停在第一句。
    if (text) return
    if (
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    )
      return
    const id = window.setInterval(
      () => setPlaceholderIdx((i) => (i + 1) % HERO_EXAMPLES.length),
      4200,
    )
    return () => window.clearInterval(id)
  }, [text])

  const submit = () => {
    const prompt = text.trim().slice(0, LANDING_PROMPT_MAX)
    onStart(prompt || undefined)
  }

  const onSubmit = (e: FormEvent) => {
    e.preventDefault()
    submit()
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || e.shiftKey) return
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    e.preventDefault()
    submit()
  }

  return (
    <form
      onSubmit={onSubmit}
      className="mx-auto mt-10 w-full max-w-3xl text-left [@media(max-height:740px)]:mt-6 animate-in"
    >
      <div className="cj-prompt rounded-2xl">
        <label htmlFor="landing-prompt" className="sr-only">
          描述你想完成的任务
        </label>
        <textarea
          id="landing-prompt"
          ref={textareaRef}
          rows={3}
          value={text}
          maxLength={LANDING_PROMPT_MAX}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={`例如：${HERO_EXAMPLES[placeholderIdx].prompt}`}
          className="block max-h-[220px] min-h-[104px] w-full resize-none bg-transparent px-5 pt-5 text-[16px] leading-7 text-fg outline-none placeholder:text-faint sm:px-6 [@media(max-height:740px)]:min-h-[84px] [@media(max-height:740px)]:pt-4"
        />
        <div className="flex items-center justify-between gap-3 px-3 pb-3 pt-1 sm:px-4">
          <span className="inline-flex min-w-0 items-center gap-1.5 truncate pl-2 text-[12px] text-faint">
            <Sparkles size={13} className="shrink-0 text-accent" aria-hidden />
            <span className="truncate">
              自动选择模型与专家<span className="hidden sm:inline"> · 登录后不会自动发送</span>
            </span>
          </span>
          <Button
            type="submit"
            variant="primary"
            shape="pill"
            className="group shrink-0 gap-1.5 pr-3.5"
          >
            免费开始
            <ArrowUp
              size={16}
              aria-hidden
              className="transition-transform group-hover:-translate-y-0.5"
            />
          </Button>
        </div>
      </div>
      <div className="mt-4 flex flex-wrap justify-center gap-2" aria-label="任务示例">
        {HERO_EXAMPLES.map((example) => {
          const Icon = example.icon
          return (
            <button
              key={example.label}
              type="button"
              onClick={() => {
                setText(example.prompt)
                textareaRef.current?.focus()
              }}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-full border border-border bg-surface/80 px-3.5 text-[13px] text-muted outline-none transition-colors hover:border-border-strong hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
            >
              <Icon size={14} aria-hidden className="text-accent" />
              {example.label}
            </button>
          )
        })}
      </div>
    </form>
  )
}

/** 一行轻量团队版入口条:桌面左文右行动单层横排,移动端自然叠排;报价严格来自公开档位真实计算。 */
function EnterpriseStrip({ onCreateOrg }: { onCreateOrg: () => void }) {
  const [anchor, setAnchor] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    api
      .listOrgPlansPublic()
      .then((plans) => {
        if (!alive) return
        const yuan = minSeatPriceYuan(plans)
        if (yuan) setAnchor(`¥${yuan}/席起`)
      })
      .catch(() => {
        // 公开档位不可用时不显示价格(写死的兜底价会在调价后变成错误报价),只保留计费方式说明。
      })
    return () => {
      alive = false
    }
  }, [])

  return (
    <section
      id="enterprise"
      aria-label="团队与企业"
      className="congjian-section border-t border-border bg-sidebar/50 px-3 py-12 sm:px-5 md:py-16"
    >
      <div className="cj-card mx-auto flex max-w-6xl flex-col justify-between gap-6 rounded-2xl px-5 py-6 sm:px-7 sm:py-7 lg:flex-row lg:items-center lg:gap-8">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-3">
            <span className="congjian-kicker">
              <Building2 size={13} aria-hidden /> 团队与企业
            </span>
            <h2 className="text-balance text-[20px] font-semibold leading-snug tracking-[-0.02em] text-fg sm:text-[23px]">
              一个人用得顺手，一支团队也管得清楚
            </h2>
          </div>
          <div className="mt-4 flex flex-wrap items-center gap-2">
            {ENTERPRISE_CAPABILITIES.map((item) => {
              const Icon = item.icon
              return (
                <span
                  key={item.label}
                  className="inline-flex items-center gap-1.5 rounded-full border border-border bg-sidebar px-3 py-1 text-[12.5px] text-muted"
                >
                  <Icon size={13} className="text-accent" aria-hidden />
                  {item.label}
                </span>
              )
            })}
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-4 border-t border-border pt-4 sm:justify-start lg:flex-nowrap lg:justify-end lg:border-t-0 lg:pt-0">
          <div className="flex items-baseline gap-1.5 text-[13.5px] text-faint">
            {anchor ? (
              <>
                <strong className="text-[18px] font-semibold tabular-nums text-fg">{anchor}</strong>
                <span>随需加席</span>
              </>
            ) : (
              <span>按席位计费，随需加席</span>
            )}
          </div>
          <Button variant="primary" shape="pill" onClick={onCreateOrg} className="shrink-0 gap-1.5">
            创建组织 <ArrowRight size={15} aria-hidden />
          </Button>
        </div>
      </div>
    </section>
  )
}

/** 页脚文字链接:桌面 18.8px 行高照旧,触屏撑到 44px 命中(a11y-B landing#2)。 */
const FOOTER_LINK_CLS =
  'text-faint hover:text-fg [@media(hover:none)]:flex [@media(hover:none)]:min-h-11 [@media(hover:none)]:items-center'

export function Landing(props: {
  /** prompt:英雄区 / 作品舞台带过来的任务原文(已 trim、限长);其余入口不带。 */
  onStart: (prompt?: string) => void
  onLogin: () => void
  onCreateOrg: () => void
  theme: Theme
  onCycleTheme: () => void
}) {
  const { onStart, onLogin, onCreateOrg, theme, onCycleTheme } = props
  // 窄屏(<md)顶部导航折叠成菜单;点任一锚点 / 按 Esc 收起。桌面端零变化。
  const [menuOpen, setMenuOpen] = useState(false)
  // 页面滚离顶部后浮动导航加深底色,首屏保持通透。
  const [scrolled, setScrolled] = useState(false)
  // Esc 收起折叠导航时把焦点还给菜单按钮(a11y-B landing#1):<nav> 直接卸载,焦点在菜单链接上会掉到 body。
  const menuButtonRef = useRef<HTMLButtonElement>(null)
  const icp = filedIcp(BRAND.icp)
  const contactEmail = brandContactEmail()
  const galleryHref = resolveGalleryHref()

  /** 顶部导航的 3 项真实入口:桌面横排与窄屏折叠菜单共用同一套链接。 */
  const navLinks = [
    { href: '#demo', label: '作品舞台' },
    { href: galleryHref, label: '案例展厅' },
    { href: '#enterprise', label: '团队版' },
  ] as const

  useEffect(() => {
    if (!menuOpen) return
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape') return
      setMenuOpen(false)
      menuButtonRef.current?.focus()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [menuOpen])

  return (
    <div
      className="congjian-landing h-full overflow-y-auto bg-bg text-fg"
      onScroll={(e) => {
        const next = e.currentTarget.scrollTop > 12
        if (next !== scrolled) setScrolled(next)
      }}
    >
      <header className="landing-safe-t sticky top-0 z-40 px-3 pt-3 sm:px-4">
        <div
          data-scrolled={scrolled || menuOpen ? 'true' : undefined}
          className="cj-nav mx-auto max-w-6xl rounded-2xl border border-border bg-sidebar/75 backdrop-blur-xl transition-[background-color,box-shadow,border-color] duration-300"
        >
          <div className="flex h-14 items-center justify-between gap-3 pl-3.5 pr-2 sm:pl-4">
            <Logo />
            <nav
              className="hidden items-center gap-1 text-[13.5px] text-muted md:flex"
              aria-label="首页导航"
            >
              {navLinks.map((link) => (
                <a
                  key={link.label}
                  href={link.href}
                  className="rounded-full px-3 py-1.5 outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {link.label}
                </a>
              ))}
            </nav>
            <div className="flex shrink-0 items-center gap-1">
              {/* 首页固定深色,这里切的主题只会带进登录页/工作区。桌面端保留(hover 有 title 说明 +
                  切换 toast);窄屏收起 —— 触屏看不到 title,按了页面又不变,只剩困惑,登录页有同一枚开关。 */}
              <div className="hidden md:block">
                <ThemeToggle theme={theme} onCycle={onCycleTheme} titleHint="影响登录后的界面" />
              </div>
              <Button
                variant="ghost"
                shape="pill"
                onClick={onLogin}
                className="text-muted hover:bg-hover hover:text-fg"
              >
                登录
              </Button>
              <Button variant="primary" shape="pill" onClick={() => onStart()}>
                免费开始
              </Button>
              <IconButton
                ref={menuButtonRef}
                aria-label={menuOpen ? '收起导航' : '打开导航'}
                aria-expanded={menuOpen}
                aria-controls={menuOpen ? 'landing-mobile-nav' : undefined}
                onClick={() => setMenuOpen((open) => !open)}
                className="text-muted hover:bg-hover hover:text-fg md:hidden"
              >
                {menuOpen ? <X size={20} /> : <Menu size={20} />}
              </IconButton>
            </div>
          </div>
          {menuOpen && (
            <nav
              id="landing-mobile-nav"
              aria-label="首页导航（折叠菜单）"
              className="border-t border-border md:hidden"
            >
              <ul className="flex flex-col px-2 py-2">
                {navLinks.map((link) => (
                  <li key={link.label}>
                    <a
                      href={link.href}
                      onClick={() => setMenuOpen(false)}
                      className="flex min-h-11 items-center rounded-xl px-3 text-[15px] text-fg outline-none transition-colors hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {link.label}
                    </a>
                  </li>
                ))}
              </ul>
            </nav>
          )}
        </div>
      </header>

      <main className="-mt-[68px]">
        <section className="relative overflow-hidden">
          <div
            aria-hidden
            className="cj-grid-fade pointer-events-none absolute inset-x-0 top-0 h-[760px]"
          />

          <div
            data-testid="landing-hero-container"
            className="relative mx-auto max-w-6xl px-5 pb-12 pt-[148px] text-center sm:pt-[172px] md:pb-16 [@media(max-height:740px)]:pb-10 [@media(max-height:740px)]:pt-24"
          >
            <span className="congjian-kicker animate-in">
              <span className="size-1.5 rounded-full bg-accent" aria-hidden />
              全能 Agent 工作台 · 旗舰多模型协同
            </span>
            <h1 className="mx-auto mt-7 max-w-5xl text-balance text-[52px] font-semibold leading-[1.08] tracking-[-0.02em] text-fg sm:text-[68px] md:text-[88px] [@media(max-height:740px)]:mt-4 [@media(max-height:740px)]:text-4xl sm:[@media(max-height:740px)]:text-5xl md:[@media(max-height:740px)]:text-6xl animate-in">
              让复杂，<span className="congjian-hero-word">从简。</span>
            </h1>
            <p className="mx-auto mt-6 max-w-2xl text-pretty text-[16.5px] leading-7 text-muted md:text-[18.5px] md:leading-8 [@media(max-height:740px)]:mt-3.5 [@media(max-height:740px)]:text-base [@media(max-height:740px)]:leading-6 animate-in">
              把目标像派活一样说出来。从简自动拆解步骤、调度旗舰模型与领域专家持续执行，直接交回可交互网页、深度研报、汇报
              PPT 与可运行代码。
            </p>

            <HeroPrompt onStart={onStart} />

            <div className="mx-auto mt-8 flex max-w-3xl flex-wrap items-center justify-center gap-x-6 gap-y-2 text-[12.5px] text-faint">
              {HERO_PILLARS.map((item) => (
                <span key={item} className="inline-flex items-center gap-1.5">
                  <Check size={13} className="text-accent" aria-hidden /> {item}
                </span>
              ))}
            </div>
            {/* 次要入口降权重:文字链接,不与输入框里的主按钮抢焦点。 */}
            <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
              <a
                href="#demo"
                className={`${buttonVariants({ variant: 'ghost', shape: 'pill', size: 'sm' })} text-muted hover:bg-hover hover:text-fg`}
              >
                直接体验真实交付物 <ArrowRight size={14} aria-hidden className="rotate-90" />
              </a>
              <DesktopDownloadLink variant="landing-hero" />
            </div>
          </div>

          <div
            id="demo"
            className="relative mx-auto max-w-6xl scroll-mt-24 px-3 pb-16 sm:px-5 md:pb-24"
          >
            <div className="relative mb-3.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-2 text-[12px] text-faint">
              <span className="font-mono tracking-[0.06em]">
                {BRAND.nameEn.toLowerCase()} · live deliverables
              </span>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="inline-flex items-center gap-1.5 text-muted">
                  <span className="size-1.5 rounded-full bg-accent" aria-hidden />
                  可交互真成品舞台 · 即点即试
                </span>
                <span aria-hidden className="hidden text-border-strong sm:inline">
                  ·
                </span>
                <span className="text-faint">5 大 GitHub MIT 开源标杆实景样板</span>
                <span aria-hidden className="hidden text-border-strong sm:inline">
                  ·
                </span>
                <a
                  href={galleryHref}
                  className="inline-flex items-center gap-1 font-medium text-accent outline-none transition-colors hover:text-accent-strong focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
                >
                  浏览全部案例展厅
                  <ArrowUpRight size={13} aria-hidden />
                </a>
              </div>
            </div>
            <div className="congjian-shell relative rounded-2xl border border-border-strong bg-surface p-2.5 shadow-float sm:p-4">
              <DemoShowcase onTry={onStart} />
            </div>
          </div>
        </section>

        <EnterpriseStrip onCreateOrg={onCreateOrg} />
      </main>

      <footer className="border-t border-border bg-code">
        <div className="mx-auto max-w-6xl px-5 py-10">
          <div className="flex flex-col justify-between gap-8 md:flex-row md:items-start">
            <div>
              <Logo compact />
              <p className="mt-4 max-w-sm text-[13px] leading-6 text-faint">{BRAND.intro}</p>
            </div>
            {/* 页脚链接触屏撑到 44px(a11y-B landing#2):列间距在 hover:none 下收掉,行高由链接自己撑。 */}
            <div className="flex flex-wrap gap-x-12 gap-y-5 text-[12.5px]">
              <div className="flex flex-col gap-2.5 [@media(hover:none)]:gap-0">
                <span className="font-medium text-fg">产品</span>
                <a href="#demo" className={FOOTER_LINK_CLS}>
                  作品舞台
                </a>
                <a href={galleryHref} className={FOOTER_LINK_CLS}>
                  案例展厅
                </a>
                <a href="#enterprise" className={FOOTER_LINK_CLS}>
                  团队版
                </a>
                <DesktopDownloadLink variant="landing-footer" className={FOOTER_LINK_CLS} />
              </div>
              <div className="flex flex-col gap-2.5 [@media(hover:none)]:gap-0">
                <span className="font-medium text-fg">条款</span>
                <a href="/terms" className={FOOTER_LINK_CLS}>
                  用户协议
                </a>
                <a href="/privacy" className={FOOTER_LINK_CLS}>
                  隐私政策
                </a>
                {contactEmail && (
                  <a href={`mailto:${contactEmail}`} className={FOOTER_LINK_CLS}>
                    联系合作
                  </a>
                )}
              </div>
              <WechatLandingFooterCard info={BRAND.wechatMp} />
            </div>
          </div>
          <div className="mt-10 flex flex-col justify-between gap-2 border-t border-border pt-6 text-[11.5px] text-faint sm:flex-row">
            <span>
              © {BRAND.year} {BRAND.company} 版权所有
            </span>
            {/* 备案位只在拿到真实备案号后出现(并按工信部要求外链备案系统);占位文案不上页脚。 */}
            {icp && (
              <a
                href="https://beian.miit.gov.cn/"
                target="_blank"
                rel="noreferrer"
                className="hover:text-fg [@media(hover:none)]:flex [@media(hover:none)]:min-h-11 [@media(hover:none)]:items-center"
              >
                {icp}
              </a>
            )}
          </div>
        </div>
      </footer>
    </div>
  )
}
