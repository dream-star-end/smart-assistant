import { useState } from 'react'
import { modelReasoningPolicy } from '@openclaude/protocol/engineModels'
import { SwarmFamilyContext } from '../hooks/useSwarmUi'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import type { LockedPublicModel, PublicModel } from '../lib/types'
import { loadBeforeAll } from '../test/moduleLoad'
import { ModelSelector, compactMobileModelLabel, modelLabel, preloadModelSelectorPanel, teamEngineLabel } from './ModelSelector'
import { parseModelDisplayMeta } from './ModelSelectorExtras'
import { usePersistentTurn } from './composer/persistentTurn'
import { sessionEffortsFor } from '../lib/modelPreferences'
import { canRunPersistent } from '../lib/persistentTurn'
import { EFFORT_OPTIONS } from './settings/labels'

loadBeforeAll(preloadModelSelectorPanel)

// 本仓 vitest 未开 globals 自动 cleanup,显式隔离每个用例的 DOM。
afterEach(() => {
  cleanup()
  localStorage.clear()
})

const MODELS: PublicModel[] = [
  { id: 'glm-5.2', display_name: 'GLM-5.2' },
  { id: 'deepseek-v4', display_name: 'DeepSeek-V4' },
  { id: 'gpt-5.6-sol', display_name: 'GPT-5.6-Sol' },
  { id: 'gpt-6-astra', display_name: 'GPT-6-Astra' },
]

/** radix DropdownMenu Trigger 在 pointerdown 开启(click 不够),jsdom 里直接发。 */
function openMenu(trigger: HTMLElement) {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' })
}

describe('ModelSelector 团队模式诚信显示', () => {
  it('常态：触发器显示用户自选模型（display_name 权威）', () => {
    render(<ModelSelector models={MODELS} selectedId="glm-5.2" onSelect={() => {}} />)
    const trigger = screen.getByRole('button', { name: '选择对话模型' })
    expect(trigger.textContent).toContain('GLM-5.2')
    expect(trigger.textContent).not.toContain('圆桌模式')
  })

  it('所选型号已不在目录时，不把列表首项或同家族型号当成当前选择', async () => {
    render(<ModelSelector models={MODELS} selectedId="gpt-6-astra-1m" onSelect={() => {}} />)
    const trigger = screen.getByRole('button', { name: '选择对话模型' })
    expect(trigger).not.toHaveTextContent('GLM-5.2')
    expect(trigger).toHaveTextContent('请选择模型')
    expect(trigger).toBeEnabled()
    openMenu(trigger)
    await screen.findAllByRole('menuitem')
    expect(document.querySelector('.model-picker-row-active')).toBeNull()
  })

  it('圆桌态：触发器保持可用并展示当前模型与圆桌微标，允许自由切换模型(OCV5-1053)', async () => {
    const modelsWithCost: PublicModel[] = [
      ...MODELS.slice(0, 3),
      { id: 'gpt-7-leader', display_name: 'GPT-7-Leader', cost_x: 4.5 },
    ]
    const onSelect = vi.fn()
    render(
      <ModelSelector
        models={modelsWithCost}
        selectedId="glm-5.2"
        onSelect={onSelect}
        collabMode="team"
        onSelectCollabMode={() => {}}
      />,
    )
    const trigger = screen.getByRole('button', { name: '选择对话模型' })
    expect(trigger).not.toBeDisabled()
    expect(trigger.textContent).toContain('GLM-5.2')
    expect(trigger.textContent).not.toContain('队长引擎 · ')
    expect(screen.getByTestId('model-trigger-collab-badge')).toHaveTextContent('圆桌')
    openMenu(trigger)
    const items = await screen.findAllByRole('menuitem')
    const target = items.find((i) => i.textContent?.includes('DeepSeek-V4'))
    expect(target).toBeTruthy()
    if (target) fireEvent.click(target)
    expect(onSelect).toHaveBeenCalledWith('deepseek-v4')
  })

  it('常态：菜单不渲染团队说明态', async () => {
    render(<ModelSelector models={MODELS} selectedId="glm-5.2" onSelect={() => {}} />)
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    await screen.findAllByRole('menuitem')
    expect(screen.queryByRole('note')).toBeNull()
    expect(screen.queryByText(/队长引擎/)).toBeNull()
  })

  it('菜单项暴露后端 exact model id，供发布门稳定选模', async () => {
    render(<ModelSelector models={MODELS} selectedId="glm-5.2" onSelect={() => {}} />)
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    await screen.findAllByRole('menuitem')
    expect(document.querySelector('[data-model-id="deepseek-v4"]')).toHaveTextContent('DeepSeek-V4')
  })

  it('圆桌态保持模型选择器可用且展示「圆桌」微标，允许自由切换模型(OCV5-1053)', async () => {
    const onSelect = vi.fn()
    const { rerender } = render(
      <ModelSelector
        models={MODELS}
        selectedId="glm-5.2"
        onSelect={onSelect}
        collabMode="team"
        onSelectCollabMode={() => {}}
      />,
    )
    const trigger = screen.getByRole('button', { name: '选择对话模型' })
    expect(trigger).not.toBeDisabled()
    expect(trigger).toHaveAttribute('data-collab-mode', 'team')
    expect(trigger.textContent).toContain('GLM-5.2')
    expect(screen.getByTestId('model-trigger-collab-badge')).toHaveTextContent('圆桌')

    openMenu(trigger)
    const items = await screen.findAllByRole('menuitem')
    const target = items.find((i) => i.textContent?.includes('DeepSeek-V4'))
    expect(target).toBeTruthy()
    if (target) fireEvent.click(target)
    expect(onSelect).toHaveBeenCalledWith('deepseek-v4')

    rerender(<ModelSelector models={MODELS} selectedId="glm-5.2" onSelect={onSelect} collabMode="solo" />)
    expect(screen.queryByTestId('model-trigger-collab-badge')).toBeNull()
  })

  it('teamEngineLabel：优先以服务端 teamLeaderModelId 为准(含 lockedModels 或未知新 id)，缺省回退协议默认', () => {
    expect(teamEngineLabel(MODELS, 'gpt-6-astra')).toBe('GPT-6-Astra')
    expect(
      teamEngineLabel(
        [{ id: 'glm-5.2', display_name: 'GLM-5.2' }],
        'gpt-7-nova',
        [{ id: 'gpt-7-nova', display_name: 'GPT-7 Nova 旗舰', min_plan_code: 'pro' } as LockedPublicModel],
      ),
    ).toBe('GPT-7 Nova 旗舰')
    expect(teamEngineLabel([{ id: 'glm-5.2' }], 'gpt-8-server-only')).toBe('gpt-8-server-only')
    expect(teamEngineLabel([{ id: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra 旗舰' }])).toBe(
      'GPT-6.3-Astra 旗舰',
    )
    expect(teamEngineLabel([{ id: 'glm-5.2' }])).toBe('GPT-6.3-Astra')
    expect(modelLabel({ id: 'x' })).toBe('x')
  })
})

describe('ModelSelector provider 健康度降级(0108)', () => {
  const DEG_MODELS: PublicModel[] = [
    { id: 'glm-5.2', display_name: 'GLM-5.2', degraded: true },
    { id: 'deepseek-v4', display_name: 'DeepSeek-V4' },
    { id: 'gpt-5.6-sol', display_name: 'GPT-5.6-Sol' },
  ]

  it('degraded 模型显示「暂不可用」徽记且禁选(aria-disabled)', async () => {
    render(<ModelSelector models={DEG_MODELS} selectedId="deepseek-v4" onSelect={() => {}} />)
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    const items = await screen.findAllByRole('menuitem')
    const deg = items.find((i) => i.textContent?.includes('GLM-5.2'))
    expect(deg).toBeTruthy()
    expect(deg?.textContent).toContain('暂不可用')
    expect(deg?.getAttribute('aria-disabled')).toBe('true')
    // 非降级模型不带徽记
    const ok = items.find((i) => i.textContent?.includes('DeepSeek-V4'))
    expect(ok?.textContent).not.toContain('暂不可用')
  })

  it('degraded 模型点击不触发 onSelect(禁选)', async () => {
    const onSelect = vi.fn()
    render(<ModelSelector models={DEG_MODELS} selectedId="deepseek-v4" onSelect={onSelect} />)
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    const items = await screen.findAllByRole('menuitem')
    const deg = items.find((i) => i.textContent?.includes('GLM-5.2'))
    if (deg) fireEvent.click(deg)
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('已选模型 degraded → 菜单顶部提示条建议换模', async () => {
    render(<ModelSelector models={DEG_MODELS} selectedId="glm-5.2" onSelect={() => {}} />)
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    const note = await screen.findByRole('note')
    expect(note.textContent).toContain('当前模型暂不可用')
    expect(note.textContent).toContain('建议改用下方可用模型')
  })

  it('已选模型健康 → 无降级提示条', async () => {
    render(<ModelSelector models={DEG_MODELS} selectedId="deepseek-v4" onSelect={() => {}} />)
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    await screen.findAllByRole('menuitem')
    expect(screen.queryByRole('note')).toBeNull()
  })
})

describe('ModelSelector Cursor 家族 + 思考档 + Fast', () => {
  const CURSOR_MODELS: PublicModel[] = [
    { id: 'cursor-auto', display_name: 'Cursor Auto' },
    { id: 'cursor-grok-4.6-high', display_name: 'Grok 4.6 High' },
    { id: 'cursor-grok-4.6-high-fast', display_name: 'Grok 4.6 High Fast' },
    { id: 'cursor-grok-4.6-low', display_name: 'Grok 4.6 Low' },
    { id: 'cursor-grok-4.6-low-fast', display_name: 'Grok 4.6 Low Fast' },
    { id: 'glm-5.2', display_name: 'GLM-5.2' },
    { id: 'cursor-fable-5-high', display_name: 'Fable 5 High (Non-ZDR)' },
  ]

  it('触发器显示家族名而不是 High Fast 组合名', () => {
    render(
      <ModelSelector
        models={CURSOR_MODELS}
        selectedId="cursor-grok-4.6-high-fast"
        onSelect={() => {}}
      />,
    )
    const trigger = screen.getByRole('button', { name: '选择对话模型' })
    expect(trigger.textContent).toContain('Grok 4.6')
    expect(trigger.textContent).not.toContain('Cursor Grok')
    expect(trigger.textContent).not.toContain('High Fast')
  })

  it('菜单按家族收拢，思考档和 Fast 可独立改写 canonical id', async () => {
    const onSelect = vi.fn()
    render(
      <ModelSelector
        models={CURSOR_MODELS}
        selectedId="cursor-grok-4.6-high-fast"
        onSelect={onSelect}
      />,
    )
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    await screen.findAllByRole('menuitem')
    expect(document.querySelector('[data-cursor-family="grok-4.6"]')).toBeTruthy()
    expect(screen.getAllByText('Grok 4.6').length).toBeGreaterThan(0)
    expect(screen.queryByText('Grok 4.6 High Fast')).toBeNull()

    const standard = document.querySelector('[data-fast="false"]')
    expect(standard).toBeTruthy()
    if (standard) fireEvent.click(standard)
    expect(onSelect).toHaveBeenCalledWith('cursor-grok-4.6-high')

    // 双栏带参数面板保持打开，可直接继续调整思考档位无需重新打开
    onSelect.mockClear()
    const low = document.querySelector('[data-effort="low"]')
    expect(low).toBeTruthy()
    if (low) fireEvent.click(low)
    expect(onSelect).toHaveBeenCalledWith('cursor-grok-4.6-low-fast')
  })

  it('Fable 没有 Fast 开关', async () => {
    render(
      <ModelSelector models={CURSOR_MODELS} selectedId="cursor-fable-5-high" onSelect={() => {}} />,
    )
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    await screen.findAllByRole('menuitem')
    expect(document.querySelector('[data-fast="true"]')).toBeNull()
  })

  // C-07:思考档位是计费相关状态(同家族 medium/high 单价不同),此前只有点开菜单才知道。
  it('触发器在 sm+ 追加当前思考档与Fast(「· 高 · Fast」),团队模式下不显示', () => {
    const { rerender } = render(
      <ModelSelector models={CURSOR_MODELS} selectedId="cursor-grok-4.6-high-fast" onSelect={() => {}} />,
    )
    const tier = screen.getByTestId('model-trigger-tier')
    expect(tier).toHaveTextContent(`· ${EFFORT_OPTIONS.find((o) => o.value === 'high')!.label} · Fast`)
    expect(tier).toHaveClass('hidden', 'sm:inline')
    rerender(<ModelSelector models={CURSOR_MODELS} selectedId="cursor-grok-4.6-low" onSelect={() => {}} />)
    expect(screen.getByTestId('model-trigger-tier')).toHaveTextContent(
      `· ${EFFORT_OPTIONS.find((o) => o.value === 'low')!.label}`,
    )
    expect(screen.getByTestId('model-trigger-tier').textContent).not.toContain('Fast')
    rerender(
      <ModelSelector models={CURSOR_MODELS} selectedId="cursor-grok-4.6-low" onSelect={() => {}} collabMode="team" />,
    )
    expect(screen.getByTestId('model-trigger-tier')).toHaveTextContent(
      `· ${EFFORT_OPTIONS.find((o) => o.value === 'low')!.label}`,
    )
    expect(screen.getByTestId('model-trigger-collab-badge')).toHaveTextContent('圆桌')
  })

  it('GPT 档位在桌面、移动端和菜单均保留 Ultra 原名', async () => {
    render(
      <ModelSelector
        open
        models={[{ id: 'gpt-6.3-astra', engine: 'codex' }]}
        selectedId="gpt-6.3-astra"
        onSelect={() => {}}
        effortSupported={['high', 'xhigh', 'max', 'ultra']}
        effortActive="ultra"
        onSelectEffort={() => {}}
      />,
    )
    expect(screen.getByTestId('model-trigger-tier')).toHaveTextContent('· Ultra')
    expect(screen.getByTestId('model-trigger-effort-mobile')).toHaveTextContent('Ultra')
    const slider = await screen.findByTestId('model-picker-effort-slider')
    expect(slider.querySelector('[data-effort="ultra"]')).toHaveTextContent('Ultra')
  })

  it('非 Cursor 模型按会话思考偏好显示档位;无偏好不显示', () => {
    const { rerender } = render(
      <ModelSelector
        models={CURSOR_MODELS}
        selectedId="glm-5.2"
        onSelect={() => {}}
        effortSupported={['low', 'high']}
        effortActive="high"
      />,
    )
    expect(screen.getByTestId('model-trigger-tier')).toHaveTextContent(
      EFFORT_OPTIONS.find((o) => o.value === 'high')!.label,
    )
    rerender(<ModelSelector models={CURSOR_MODELS} selectedId="glm-5.2" onSelect={() => {}} />)
    expect(screen.queryByTestId('model-trigger-tier')).toBeNull()
  })
})

describe('ModelSelector 官方 Grok 4.7 Fast 是速度开关', () => {
  const GROK_MODELS: PublicModel[] = [
    { id: 'grok-build', display_name: 'Grok 4.7', cost_x: 3.4 },
    { id: 'grok-build-fast', display_name: 'Grok 4.7 Fast', cost_x: 6.8 },
    { id: 'glm-5.2', display_name: 'GLM-5.2' },
  ]

  it('触发器保持 Grok 4.7，Fast 只出现在档位里', () => {
    render(
      <ModelSelector
        models={GROK_MODELS}
        selectedId="grok-build-fast"
        onSelect={() => {}}
        effortSupported={['high']}
        effortActive="high"
      />,
    )
    const trigger = screen.getByRole('button', { name: '选择对话模型' })
    expect(trigger.textContent).toContain('Grok 4.7')
    expect(trigger.textContent).not.toContain('Grok 4.7 Fast')
    expect(screen.getByTestId('model-trigger-tier').textContent).toContain('Fast')
  })

  it('菜单只有一行 Grok 4.7，Fast 开关改写 catalog id', async () => {
    const onSelect = vi.fn()
    render(<ModelSelector models={GROK_MODELS} selectedId="grok-build" onSelect={onSelect} />)
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    await screen.findAllByRole('menuitem')
    expect(document.querySelector('[data-grok-family="grok-build"]')).toBeTruthy()
    expect(screen.queryByText('Grok 4.7 Fast')).toBeNull()
    const fast = document.querySelector('[data-fast="true"]')
    expect(fast).toBeTruthy()
    if (fast) fireEvent.click(fast)
    expect(onSelect).toHaveBeenCalledWith('grok-build-fast')
  })
})

// C-08:当前模型被后端标 degraded 时 trigger 无任何标识,只有点开菜单才看到。
describe('ModelSelector 降级模型 trigger 标识', () => {
  const DEG_MODELS: PublicModel[] = [
    { id: 'glm-5.2', display_name: 'GLM-5.2', degraded: true },
    { id: 'deepseek-v4', display_name: 'DeepSeek-V4' },
  ]

  it('已选模型 degraded → trigger 带警示图标与 title;健康模型无', () => {
    const { rerender } = render(<ModelSelector models={DEG_MODELS} selectedId="glm-5.2" onSelect={() => {}} />)
    const trigger = screen.getByRole('button', { name: '选择对话模型' })
    expect(trigger).toHaveAttribute('data-degraded', 'true')
    expect(trigger).toHaveAttribute('title', '当前模型暂不可用，点击更换')
    expect(screen.getByTestId('model-trigger-degraded')).toBeInTheDocument()
    rerender(<ModelSelector models={DEG_MODELS} selectedId="deepseek-v4" onSelect={() => {}} />)
    expect(screen.getByRole('button', { name: '选择对话模型' })).not.toHaveAttribute('data-degraded')
    expect(screen.queryByTestId('model-trigger-degraded')).toBeNull()
  })
})

describe('ModelSelector Cursor Opus/Fable 上下文档(turn 级 contextTier)', () => {
  const CURSOR_MODELS: PublicModel[] = [
    { id: 'cursor-auto', display_name: 'Cursor Auto' },
    { id: 'cursor-grok-4.6-high', display_name: 'Grok 4.6 High' },
    { id: 'cursor-fable-5-high', display_name: 'Fable 5 High' },
    { id: 'cursor-opus-5-high', display_name: 'Opus 5 High' },
    { id: 'glm-5.2', display_name: 'GLM-5.2' },
  ]

  it('Fable 选中时渲染 300k / 1M 两档,默认高亮 300k,点击 1M 上抛 onSelectContextTier', async () => {
    const onSelectContextTier = vi.fn()
    render(
      <ModelSelector
        models={CURSOR_MODELS}
        selectedId="cursor-fable-5-high"
        onSelect={() => {}}
        onSelectContextTier={onSelectContextTier}
      />,
    )
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    await screen.findAllByRole('menuitem')
    const std = document.querySelector('[data-cursor-context="300k"]')
    const long = document.querySelector('[data-cursor-context="1m"]')
    expect(std).toBeTruthy()
    expect(long).toBeTruthy()
    expect(std?.textContent).toContain('默认')
    // 药丸圆点滑块去掉生硬 ✓ 对勾，使用蓝色胶囊填充条 + data-active + aria-pressed 表达选中
    expect(std).toHaveAttribute('aria-pressed', 'true')
    expect(std).toHaveAttribute('data-active', 'true')
    expect(screen.getByTestId('model-picker-context-slider')).toHaveAttribute('data-slider-index', '0')
    expect(std?.querySelector('svg')).toBeNull()
    expect(long).toHaveAttribute('aria-pressed', 'false')
    expect(long?.querySelector('svg')).toBeNull()
    if (long) fireEvent.click(long)
    expect(onSelectContextTier).toHaveBeenCalledWith('1m')
  })

  it('contextTier=1m 时高亮 1M 行,且不改写 model id(onSelect 不被调用)', async () => {
    const onSelect = vi.fn()
    const onSelectContextTier = vi.fn()
    render(
      <ModelSelector
        models={CURSOR_MODELS}
        selectedId="cursor-opus-5-high"
        onSelect={onSelect}
        contextTier="1m"
        onSelectContextTier={onSelectContextTier}
      />,
    )
    const trigger = screen.getByRole('button', { name: '选择对话模型' })
    expect(trigger).toHaveTextContent('Opus 5 1M')
    openMenu(trigger)
    await screen.findAllByRole('menuitem')
    const std = document.querySelector('[data-cursor-context="300k"]')
    const long = document.querySelector('[data-cursor-context="1m"]')
    expect(long).toHaveAttribute('aria-pressed', 'true')
    expect(long).toHaveAttribute('data-active', 'true')
    expect(screen.getByTestId('model-picker-context-slider')).toHaveAttribute('data-slider-index', '1')
    expect(std).toHaveAttribute('aria-pressed', 'false')
    expect(std).toHaveAttribute('data-active', 'false')
    if (std) fireEvent.click(std)
    expect(onSelectContextTier).toHaveBeenCalledWith('300k')
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('非 Opus/Fable(Grok / Auto / 非 Cursor)或未提供回调时不渲染上下文档', async () => {
    for (const selectedId of ['cursor-grok-4.6-high', 'cursor-auto', 'glm-5.2']) {
      render(
        <ModelSelector
          models={CURSOR_MODELS}
          selectedId={selectedId}
          onSelect={() => {}}
          onSelectContextTier={() => {}}
        />,
      )
      openMenu(screen.getByRole('button', { name: '选择对话模型' }))
      await screen.findAllByRole('menuitem')
      expect(document.querySelector('[data-cursor-context]')).toBeNull()
      cleanup()
    }
    // 演示态等场景不传回调 → Fable 也不显示该档位
    render(
      <ModelSelector models={CURSOR_MODELS} selectedId="cursor-fable-5-high" onSelect={() => {}} />,
    )
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    await screen.findAllByRole('menuitem')
    expect(document.querySelector('[data-cursor-context]')).toBeNull()
  })
})

describe('ModelSelector locked rows + promo badge', () => {
  const MODELS: PublicModel[] = [
    { id: 'glm-5.2', display_name: 'GLM-5.2', promo_label: '限时半价' },
    { id: 'cursor-grok-4.6-high', display_name: 'Grok 4.6 High' },
    { id: 'glm-5.3', display_name: 'GLM-5.3', degraded: true },
  ]
  const LOCKED: LockedPublicModel[] = [
    {
      id: 'cursor-opus-5-high',
      display_name: 'Opus 5 High',
      min_plan_code: 'lite',
      min_plan_name: 'Lite',
      promo_label: '限时半价',
      cost_x: 6.5,
    },
    {
      id: 'cursor-opus-5-high-fast',
      display_name: 'Opus 5 High Fast',
      min_plan_code: 'lite',
      min_plan_name: 'Lite',
    },
  ]

  it('usable row with promo_label shows the badge in the menu and trigger', async () => {
    render(<ModelSelector models={MODELS} selectedId="glm-5.2" onSelect={() => {}} />)
    const trigger = screen.getByRole('button', { name: '选择对话模型' })
    expect(trigger.textContent).toContain('限时半价')
    openMenu(trigger)
    const items = await screen.findAllByRole('menuitem')
    const glm = items.find((i) => i.getAttribute('data-model-id') === 'glm-5.2')
    expect(glm?.textContent).toContain('限时半价')
  })

  it('locked family renders with data-locked + lock icon after usable and before degraded', async () => {
    render(
      <ModelSelector
        models={MODELS}
        lockedModels={LOCKED}
        selectedId="glm-5.2"
        onSelect={() => {}}
      />,
    )
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    const items = await screen.findAllByRole('menuitem')
    const ids = items.map(
      (i) => i.getAttribute('data-cursor-family') || i.getAttribute('data-model-id'),
    )
    expect(ids).toEqual(['glm-5.2', 'grok-4.6', 'opus-5', 'glm-5.3'])
    const locked = document.querySelector('[data-locked="true"][data-cursor-family="opus-5"]')
    expect(locked).toBeTruthy()
    expect(locked?.textContent).toContain('Opus 5')
    expect(locked?.textContent).toContain('限时半价')
    expect(locked?.querySelector('svg')).toBeTruthy()
    expect(locked?.getAttribute('aria-disabled')).not.toBe('true')
  })

  it('clicking a locked row calls onLockedSelect and not onSelect', async () => {
    const onSelect = vi.fn()
    const onLockedSelect = vi.fn()
    render(
      <ModelSelector
        models={MODELS}
        lockedModels={LOCKED}
        selectedId="glm-5.2"
        onSelect={onSelect}
        onLockedSelect={onLockedSelect}
      />,
    )
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    await screen.findAllByRole('menuitem')
    const locked = document.querySelector('[data-locked="true"][data-cursor-family="opus-5"]')
    expect(locked).toBeTruthy()
    if (locked) fireEvent.click(locked)
    expect(onSelect).not.toHaveBeenCalled()
    expect(onLockedSelect).toHaveBeenCalledWith({
      label: 'Opus 5',
      minPlanCode: 'lite',
      minPlanName: 'Lite',
      modelId: 'cursor-opus-5-high',
    })
  })

  it('models empty + one locked cursor family: trigger enabled, click locked calls onLockedSelect only', async () => {
    const onSelect = vi.fn()
    const onLockedSelect = vi.fn()
    render(
      <ModelSelector
        models={[]}
        lockedModels={LOCKED}
        onSelect={onSelect}
        onLockedSelect={onLockedSelect}
      />,
    )
    const trigger = screen.getByRole('button', { name: '选择对话模型' })
    expect(trigger).toBeEnabled()
    expect(trigger.textContent).toContain('暂无可用模型')
    openMenu(trigger)
    await screen.findAllByRole('menuitem')
    const locked = document.querySelector('[data-locked="true"][data-cursor-family="opus-5"]')
    expect(locked).toBeTruthy()
    if (locked) fireEvent.click(locked)
    expect(onLockedSelect).toHaveBeenCalledTimes(1)
    expect(onSelect).not.toHaveBeenCalled()
  })
})

// 573b7c88b(2026-09-22)在 selfhost 退役了 GPT-5.6 的上下文家族,成对家族现在是
// gpt-6-astra / gpt-6.1-sol / gpt-6-luna / kimi-k3(packages/protocol/src/engineModels.ts)。
describe('ModelSelector GPT/Kimi 上下文档', () => {
  const MODELS: PublicModel[] = [
    { id: 'glm-5.3', display_name: 'GLM-5.3', cost_x: 0.5 },
    { id: 'gpt-6.1-sol', display_name: 'GPT-6.1-Sol', cost_x: 11.3 },
    { id: 'gpt-6.1-sol-1m', display_name: 'GPT-6.1-Sol', cost_x: 22.6 },
    { id: 'k3-256k', display_name: 'Kimi K3 256K', cost_x: 1.6 },
    { id: 'kimi-k3', display_name: 'Kimi K3', cost_x: 3.2 },
  ]

  it('触发器显示 GPT 家族名并带 xN', () => {
    render(<ModelSelector models={MODELS} selectedId="gpt-6.1-sol" onSelect={() => {}} />)
    const trigger = screen.getByRole('button', { name: '选择对话模型' })
    expect(trigger.textContent).toContain('GPT-6.1-Sol')
    expect(trigger.textContent).toContain('x11.3')
  })

  it('trigger 保留 CostMark', () => {
    render(<ModelSelector models={MODELS} selectedId="gpt-6.1-sol" onSelect={() => {}} />)
    const trigger = screen.getByRole('button', { name: '选择对话模型' })
    expect(trigger.textContent).toContain('x11.3')
  })

  it('1M 上下文跟随真实型号显示在胶囊和摘要，不依赖 ID 后缀', async () => {
    render(<ModelSelector models={MODELS} selectedId="kimi-k3" onSelect={vi.fn()} />)
    const trigger = screen.getByRole('button', { name: '选择对话模型' })
    expect(trigger).toHaveTextContent('Kimi K3 1M')
    openMenu(trigger)
    expect(await screen.findByTestId('model-picker-extras-summary')).toHaveTextContent('Kimi K3 1M')
    expect(document.querySelector('[data-context="1m"]')).toHaveAttribute('aria-pressed', 'true')
  })

  it('菜单收成 Kimi K3 一行，1M 开关改写 canonical id', async () => {
    const onSelect = vi.fn()
    render(<ModelSelector models={MODELS} selectedId="k3-256k" onSelect={onSelect} />)
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    await screen.findAllByRole('menuitem')
    expect(document.querySelector('[data-context-family="kimi-k3"]')).toBeTruthy()
    expect(screen.queryByText('Kimi K3 256K')).toBeNull()
    const long = document.querySelector('[data-context="1m"]')
    expect(long).toBeTruthy()
    expect(long?.textContent).toContain('1.5 倍基础单价')
    if (long) fireEvent.click(long)
    expect(onSelect).not.toHaveBeenCalled()

    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('超长上下文（1M）的基础单价是标准模式的 1.5 倍')
    expect(dialog).toHaveTextContent('实际总费用不一定只增加 50%')
    expect(dialog).toHaveTextContent('重复读取费用会持续累计')
    fireEvent.click(screen.getByRole('button', { name: '仍要切换' }))
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith('kimi-k3'))
  })

  it('标准档降级而家族选择回退到 1M 时仍先确认', async () => {
    const onSelect = vi.fn()
    const degradedModels: PublicModel[] = [
      { id: 'glm-5.3', display_name: 'GLM-5.3' },
      { id: 'gpt-6.1-sol', display_name: 'GPT-6.1-Sol', degraded: true },
      { id: 'gpt-6.1-sol-1m', display_name: 'GPT-6.1-Sol' },
    ]
    render(<ModelSelector models={degradedModels} selectedId="glm-5.3" onSelect={onSelect} />)
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    await screen.findAllByRole('menuitem')
    const family = document.querySelector('[data-context-family="gpt-6.1-sol"]')
    expect(family).toBeTruthy()
    if (family) fireEvent.click(family)

    await screen.findByRole('dialog')
    expect(onSelect).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '仍要切换' }))
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith('gpt-6.1-sol-1m'))
  })

  it('取消 1M 风险确认时保留标准上下文', async () => {
    const onSelect = vi.fn()
    render(<ModelSelector models={MODELS} selectedId="gpt-6.1-sol" onSelect={onSelect} />)
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    await screen.findAllByRole('menuitem')
    const long = document.querySelector('[data-context="1m"]')
    expect(long).toBeTruthy()
    if (long) fireEvent.click(long)

    await screen.findByRole('dialog')
    fireEvent.click(screen.getByRole('button', { name: '保留标准' }))
    expect(onSelect).not.toHaveBeenCalled()
  })
})

// 2026-09-05 的「更多 GPT 模型」折叠组只为 GPT-5.6 Terra/Luna(protocol collapsedByDefault)而设;
// 573b7c88b 在 selfhost 退役了 GPT-5.6,现行成对家族没有一个默认折叠,折叠头在本版目录上没有成员。
// 原来的 4 条折叠/展开用例已删除(OCV5-343),这里只锁住 GPT-6 家族按目录顺序直接可见、不出折叠头。
describe('ModelSelector Astra 400K', () => {
  const models = ['gpt-6.3-astra', 'gpt-6.3-astra-400k', 'gpt-6.3-astra-1m'].map((id) => ({
    id, display_name: 'GPT-6.3-Astra',
  }))

  it('groups three tiers, applies 400K without a premium dialog, and still confirms 1M', async () => {
    const onSelect = vi.fn()
    function Picker() {
      const [id, setId] = useState('gpt-6.3-astra')
      return <ModelSelector models={models} selectedId={id} onSelect={(next) => {
        onSelect(next)
        setId(next)
      }} />
    }
    render(<Picker />)
    const trigger = screen.getByRole('button', { name: '选择对话模型' })
    openMenu(trigger)
    const slider = await screen.findByTestId('model-picker-context-slider')
    expect(document.querySelectorAll('[data-context-family="gpt-6.3-astra"]')).toHaveLength(1)
    expect(slider).toHaveAttribute('data-slider-index', '0')
    fireEvent.click(document.querySelector('[data-context="400k"]')!)
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith('gpt-6.3-astra-400k'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(trigger).toHaveTextContent('400K')
    if (!document.querySelector('[data-context="1m"]')) openMenu(trigger)
    expect(await screen.findByTestId('model-picker-context-slider')).toHaveAttribute('data-slider-index', '1')
    fireEvent.click(document.querySelector('[data-context="1m"]')!)
    expect(await screen.findByRole('dialog')).toHaveTextContent('1.5 倍')
    expect(onSelect).toHaveBeenCalledTimes(1)
  })

  it('持续模式标明仅本页下一条，切换型号失效后不再显示开启状态', async () => {
    function Picker({ id }: { id: string }) {
      const persistent = usePersistentTurn('session-1', id, true, vi.fn())
      return persistent.wrap(
        <ModelSelector models={models} selectedId={id} onSelect={vi.fn()} open />
      )
    }
    const { rerender } = render(<Picker id="gpt-6.3-astra" />)
    const toggle = await screen.findByRole('button', { name: /持续模式/ })
    expect(toggle).toHaveTextContent('仅本页下一条')
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    expect(toggle).toHaveTextContent('已开启')
    rerender(<Picker id="gpt-6.3-astra-400k" />)
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    expect(toggle).toHaveTextContent('已失效 · 清除')
    fireEvent.click(toggle)
    expect(toggle).toHaveTextContent('仅本页下一条')
  })

  it('400K 切换时不可选择已失效的标准或 1M 档位', async () => {
    const onSelect = vi.fn()
    render(<ModelSelector models={models.map(m => ({ ...m, degraded: !m.id.endsWith('400k') }))}
      selectedId="gpt-6.3-astra-400k" onSelect={onSelect} open />)
    const slider = await screen.findByTestId('model-picker-context-slider')
    expect(slider.querySelector('[data-context="standard"]')).toBeDisabled()
    expect(slider.querySelector('[data-context="1m"]')).toBeDisabled()
    expect(slider.querySelector('[data-context="400k"]')).toBeEnabled()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('never offers 400K when absent from the authorized catalog', async () => {
    render(<ModelSelector models={models.filter((m) => !m.id.endsWith('400k'))}
      selectedId="gpt-6.3-astra" onSelect={vi.fn()} />)
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    await screen.findByTestId('model-picker-context-slider')
    expect(document.querySelector('[data-context="400k"]')).toBeNull()
    expect(document.querySelector('[data-context="1m"]')).toBeTruthy()
  })
})

describe('ModelSelector GPT-6 家族(selfhost 无默认折叠组)', () => {
  const MODELS: PublicModel[] = [
    { id: 'glm-5.3', display_name: 'GLM-5.3' },
    { id: 'gpt-6-astra', display_name: 'GPT-6-Astra', cost_x: 22.6 },
    { id: 'gpt-6-astra-1m', display_name: 'GPT-6-Astra', cost_x: 33.9 },
    { id: 'gpt-6.1-sol', display_name: 'GPT-6.1-Sol', cost_x: 11.3 },
    { id: 'gpt-6.1-sol-1m', display_name: 'GPT-6.1-Sol', cost_x: 22.6 },
    { id: 'gpt-6-luna', display_name: 'GPT-6-Luna' },
    { id: 'gpt-6-luna-1m', display_name: 'GPT-6-Luna' },
  ]

  it('GPT-6 家族按目录顺序直接可见,不渲染折叠头', async () => {
    render(<ModelSelector models={MODELS} selectedId="gpt-6.1-sol" onSelect={() => {}} />)
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    await screen.findAllByRole('menuitem')
    const families = Array.from(document.querySelectorAll('[data-context-family]')).map((el) =>
      el.getAttribute('data-context-family'),
    )
    expect(families).toEqual(['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-luna'])
    expect(screen.getByText('GPT-6-Luna')).toBeInTheDocument()
    expect(document.querySelector('[data-collapsed-group]')).toBeNull()
    expect(screen.queryByText('更多模型')).toBeNull()
  })

  it('GPT-6.2 Astra/Sol 家族按目录顺序直接可见,不渲染折叠头', async () => {
    const models62: PublicModel[] = [
      { id: 'glm-5.3', display_name: 'GLM-5.3' },
      { id: 'gpt-6.2-astra', display_name: 'GPT-6.2-Astra' },
      { id: 'gpt-6.2-astra-1m', display_name: 'GPT-6.2-Astra' },
      { id: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol' },
      { id: 'gpt-6.2-sol-1m', display_name: 'GPT-6.2-Sol' },
      { id: 'gpt-6-luna', display_name: 'GPT-6-Luna' },
      { id: 'gpt-6-luna-1m', display_name: 'GPT-6-Luna' },
    ]
    render(<ModelSelector models={models62} selectedId="gpt-6.2-astra" onSelect={() => {}} />)
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    await screen.findAllByRole('menuitem')
    const families = Array.from(document.querySelectorAll('[data-context-family]')).map((el) =>
      el.getAttribute('data-context-family'),
    )
    expect(families).toEqual(['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-luna'])
    expect(screen.getAllByText('GPT-6.2-Astra').length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText('GPT-6.2-Sol')).toBeInTheDocument()
    expect(document.querySelector('[data-collapsed-group]')).toBeNull()
    expect(screen.queryByText('更多模型')).toBeNull()
  })
})

// OCV5-425: OpenCode Go models sit in the collapsed「更多模型」group; the main list stays as is.
describe('ModelSelector「更多模型」(OpenCode Go)', () => {
  const MODELS: PublicModel[] = [
    { id: 'deepseek-v4-flash', display_name: 'DeepSeek V4 Flash' },
    { id: 'kimi-k3', display_name: 'Kimi K3' },
    { id: 'kimi-k3-go', display_name: 'Kimi K3 (Go)' },
    { id: 'qwen3.8-max-go', display_name: 'Qwen3.8 Max (Go)' },
  ]

  it('main-list models stay visible; Go models only appear after expanding the group', async () => {
    render(<ModelSelector models={MODELS} selectedId="deepseek-v4-flash" onSelect={() => {}} />)
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    await screen.findAllByRole('menuitem')
    expect(screen.getAllByText('DeepSeek V4 Flash').length).toBeGreaterThan(0)
    expect(screen.getByText('Kimi K3')).toBeInTheDocument()
    const header = document.querySelector('[data-collapsed-group]')
    expect(header?.getAttribute('data-collapsed-group')).toBe('closed')
    expect(screen.getByText('更多模型')).toBeInTheDocument()
    expect(screen.queryByText('Kimi K3 (Go)')).toBeNull()
    if (header) fireEvent.click(header)
    expect(await screen.findByText('Kimi K3 (Go)')).toBeInTheDocument()
    expect(screen.getByText('Qwen3.8 Max (Go)')).toBeInTheDocument()
  })

  it('a selected Go model opens the group so the selection stays visible', async () => {
    render(<ModelSelector models={MODELS} selectedId="qwen3.8-max-go" onSelect={() => {}} />)
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    await screen.findAllByRole('menuitem')
    expect(document.querySelector('[data-collapsed-group]')?.getAttribute('data-collapsed-group')).toBe('open')
    expect(screen.getAllByText('Qwen3.8 Max (Go)').length).toBeGreaterThan(0)
  })
})

const MANY_MODELS: PublicModel[] = Array.from({ length: 9 }, (_, i) => ({
  id: `plain-many-${i}`,
  display_name: i === 3 ? 'Zebra Unique' : `Alpha ${i}`,
}))

describe('ModelSelector 实时搜索过滤与键盘友好操作(P1 Interact-1)', () => {
  it('顶部渲染搜索框，支持按显示名、家族名、ID、能力标签(蜂群/长上下文)及折叠组实时过滤，含清空与无结果空态', async () => {
    const searchModels: PublicModel[] = [
      ...MANY_MODELS,
      { id: 'antigravity-gemini-4-neon', display_name: 'Gemini 4 Neon (Antigravity)', engine: 'antigravity' },
      { id: 'claude-sonnet-4-6-1m', display_name: 'Claude Sonnet 4.6 (1M)', context_window: 1_000_000 },
      { id: 'kimi-k3-go', display_name: 'Kimi K3 (Go)' },
    ]
    const onSelect = vi.fn()
    render(<ModelSelector models={searchModels} selectedId="plain-many-0" onSelect={onSelect} />)
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    await screen.findAllByRole('menuitem')

    const input = screen.getByRole('textbox', { name: '搜索模型' })
    expect(input).toBeInTheDocument()
    expect(screen.queryByTestId('model-picker-search-clear')).toBeNull()

    // 1. 按显示名过滤
    fireEvent.change(input, { target: { value: 'Zebra' } })
    expect(screen.getByTestId('model-picker-search-clear')).toBeInTheDocument()
    let items = screen.getAllByRole('menuitem')
    expect(items).toHaveLength(1)
    expect(items[0]?.textContent).toContain('Zebra Unique')

    // 2. 按能力标签「蜂群」过滤
    fireEvent.change(input, { target: { value: '蜂群' } })
    items = screen.getAllByRole('menuitem')
    expect(items).toHaveLength(1)
    expect(items[0]?.getAttribute('data-model-id')).toBe('antigravity-gemini-4-neon')

    // 3. 按能力标签「长上下文」过滤
    fireEvent.change(input, { target: { value: '长上下文' } })
    items = screen.getAllByRole('menuitem')
    expect(items.some((i) => i.getAttribute('data-model-id') === 'claude-sonnet-4-6-1m')).toBe(true)

    // 4. 折叠组模型(如 OpenCode Go)无需先手动展开即可搜出，且支持键盘 ArrowDown / Enter 选择
    fireEvent.change(input, { target: { value: 'kimi-k3-go' } })
    items = screen.getAllByRole('menuitem')
    expect(items).toHaveLength(1)
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(items[0])

    // 5. 无结果空态 + 清空恢复
    fireEvent.change(input, { target: { value: 'nonexistent-xyz-999' } })
    expect(screen.getByTestId('model-picker-search-empty')).toHaveTextContent('未找到匹配的模型')
    fireEvent.click(screen.getByTestId('model-picker-search-clear'))
    expect((input as HTMLInputElement).value).toBe('')
    expect(screen.queryByTestId('model-picker-search-empty')).toBeNull()
    expect(screen.getAllByRole('menuitem').some((i) => i.textContent?.includes('Alpha 0'))).toBe(true)

    // 6. 输入法确认候选不切换模型，确认后单独按 Enter 才选首项。
    fireEvent.change(input, { target: { value: 'Zebra Unique' } })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })
    expect(onSelect).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledWith('plain-many-3')
  })
})

describe('ModelSelector 受控开合', () => {
  it('open 受控为 true 时菜单按 prop 打开', async () => {
    render(
      <ModelSelector models={MODELS} selectedId="glm-5.2" onSelect={() => {}} open />,
    )
    const items = await screen.findAllByRole('menuitem')
    expect(items.some((i) => i.textContent?.includes('DeepSeek-V4'))).toBe(true)
  })
})

// C-28:modelSwitchPreparing(压缩上下文切换中)时 trigger 只是禁用,用户不知道在等什么。
describe('ModelSelector 切换中态', () => {
  it('loading 且已有选中模型 → spinner + 「切换中…」+ aria-busy;不 loading 时无', () => {
    const { rerender } = render(<ModelSelector models={MODELS} selectedId="glm-5.2" onSelect={() => {}} loading />)
    const trigger = screen.getByRole('button', { name: '选择对话模型' })
    expect(trigger).toBeDisabled()
    expect(trigger).toHaveAttribute('aria-busy', 'true')
    expect(trigger).toHaveAttribute('title', '正在切换模型，请稍候')
    expect(screen.getByTestId('model-trigger-spinner')).toBeInTheDocument()
    expect(screen.getByTestId('model-trigger-loading')).toHaveTextContent('切换中…')
    expect(trigger.textContent).toContain('GLM-5.2')
    rerender(<ModelSelector models={MODELS} selectedId="glm-5.2" onSelect={() => {}} />)
    expect(screen.queryByTestId('model-trigger-spinner')).toBeNull()
    expect(screen.queryByTestId('model-trigger-loading')).toBeNull()
  })

  it('切换中给出「取消」入口(trigger 被禁用,这是唯一出口);未提供时不渲染', () => {
    const onCancel = vi.fn()
    const { rerender } = render(
      <ModelSelector models={MODELS} selectedId="glm-5.2" onSelect={() => {}} loading onCancelSwitch={onCancel} />,
    )
    fireEvent.click(screen.getByTestId('model-switch-cancel'))
    expect(onCancel).toHaveBeenCalledTimes(1)
    rerender(<ModelSelector models={MODELS} selectedId="glm-5.2" onSelect={() => {}} />)
    expect(screen.queryByTestId('model-switch-cancel')).toBeNull()
  })

  it('loading 且列表为空 → 仍显示「加载模型…」,不显示「切换中」', () => {
    render(<ModelSelector models={[]} selectedId={undefined} onSelect={() => {}} loading />)
    const trigger = screen.getByRole('button', { name: '选择对话模型' })
    expect(trigger.textContent).toContain('加载模型…')
    expect(screen.queryByTestId('model-trigger-loading')).toBeNull()
  })
})

describe('ModelSelector 打开后焦点', () => {
  it('打开菜单后焦点落在菜单容器内且顶部提供搜索框', async () => {
    render(<ModelSelector models={MODELS} selectedId="glm-5.2" onSelect={() => {}} />)
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    await screen.findAllByRole('menuitem')
    expect(screen.getByRole('textbox', { name: '搜索模型' })).toBeInTheDocument()
    await waitFor(() => expect(document.activeElement?.closest('[role="menu"]')).not.toBeNull())
  })
})

describe('ModelSelector 最近使用', () => {
  afterEach(() => {
    localStorage.clear()
  })

  // C-27:切过同家族不同档位后,「最近」会出现与当前选中同一家族的行且带 ✓,与主列表重复。
  it('与当前选中同一 Cursor 家族的最近记录不进「最近」分组;其它家族照常', async () => {
    const GROK_MODELS: PublicModel[] = [
      { id: 'cursor-grok-4.6-high-fast', display_name: 'Grok 4.6 High Fast' },
      { id: 'cursor-grok-4.6-low', display_name: 'Grok 4.6 Low' },
      { id: 'glm-5.2', display_name: 'GLM-5.2' },
      { id: 'deepseek-v4', display_name: 'DeepSeek-V4' },
    ]
    localStorage.setItem('oc_v5_recent_models', JSON.stringify(['cursor-grok-4.6-low', 'glm-5.2']))
    render(<ModelSelector models={GROK_MODELS} selectedId="cursor-grok-4.6-high-fast" onSelect={() => {}} />)
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    await screen.findAllByRole('menuitem')
    const recentLabel = document.querySelector('[data-recent-group="true"]')
    expect(recentLabel).toBeTruthy()
    // 「最近」分组 = 标签之后、分隔线之前的兄弟节点。
    const recentIds: string[] = []
    for (let el = recentLabel?.nextElementSibling; el && el.getAttribute('role') !== 'separator'; el = el.nextElementSibling) {
      const id = el.getAttribute('data-model-id')
      if (id) recentIds.push(id)
    }
    // 同家族(grok)不出现在最近;glm-5.2 出现。
    expect(recentIds).toEqual(['glm-5.2'])
    expect(document.querySelectorAll('[data-recent-group="true"]')).toHaveLength(1)
  })

  it('选过的模型出现在「最近」分组', async () => {
    const onSelect = vi.fn()
    render(<ModelSelector models={MODELS} selectedId="glm-5.2" onSelect={onSelect} />)
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    const items = await screen.findAllByRole('menuitem')
    const target = items.find((i) => i.textContent?.includes('DeepSeek-V4'))
    expect(target).toBeTruthy()
    if (target) fireEvent.click(target)
    expect(onSelect).toHaveBeenCalledWith('deepseek-v4')

    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    const recentLabel = await screen.findByText('最近')
    expect(recentLabel).toBeInTheDocument()
    expect(document.querySelector('[data-recent-group="true"]')).toBeTruthy()
    const recentItem = document.querySelector('[data-recent-group="true"]')
      ?.parentElement
      ?.querySelector('[data-model-id="deepseek-v4"]')
    expect(recentItem).toBeTruthy()
    expect(recentItem?.textContent).toContain('DeepSeek-V4')
  })
})

function stubNarrowViewport(narrow: boolean) {
  const original = window.matchMedia
  window.matchMedia = ((query: string) =>
    ({
      matches: query === '(max-width: 639px)' ? narrow : false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList) as typeof window.matchMedia
  return () => {
    window.matchMedia = original
  }
}

describe('ModelSelector 窄屏贴底 sheet', () => {
  const CURSOR_MODELS: PublicModel[] = [
    { id: 'cursor-grok-4.6-high', display_name: 'Grok 4.6 High' },
    { id: 'cursor-grok-4.6-low', display_name: 'Grok 4.6 Low' },
    { id: 'cursor-grok-4.6-medium', display_name: 'Grok 4.6 Medium' },
    { id: 'glm-5.2', display_name: 'GLM-5.2' },
  ]

  it('宽屏仍走下拉菜单,不渲染 dialog sheet', async () => {
    const restore = stubNarrowViewport(false)
    try {
      render(
        <ModelSelector models={CURSOR_MODELS} selectedId="cursor-grok-4.6-high" onSelect={() => {}} />,
      )
      openMenu(screen.getByRole('button', { name: '选择对话模型' }))
      await screen.findAllByRole('menuitem')
      expect(screen.getByRole('menu')).toBeInTheDocument()
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(screen.queryByTestId('model-picker-sheet')).toBeNull()
    } finally {
      restore()
    }
  })

  it('窄屏打开为贴底 sheet:遮罩 dialog + 单一滚动容器容纳模型与思考档', async () => {
    const restore = stubNarrowViewport(true)
    try {
      render(
        <ModelSelector models={CURSOR_MODELS} selectedId="cursor-grok-4.6-high" onSelect={() => {}} />,
      )
      fireEvent.click(screen.getByRole('button', { name: '选择对话模型' }))
      const dialog = await screen.findByRole('dialog')
      expect(dialog.className).toContain('model-picker-sheet')
      expect(dialog.className).toContain('overflow-hidden')
      expect(screen.getByTestId('model-picker-sheet')).toBeInTheDocument()
      const scroll = screen.getByTestId('model-picker-sheet-scroll')
      expect(scroll).toHaveAttribute('role', 'menu')
      expect(scroll.className).toContain('overflow-y-auto')
      expect(scroll.className).toContain('overscroll-contain')
      expect(scroll.querySelector('.overflow-y-auto')).toBeNull()
      expect(screen.getAllByText('选择对话模型').length).toBeGreaterThan(0)
      expect(screen.getByTestId('model-picker-sheet').textContent).toMatch(/选择对话模型/)
      expect(screen.getAllByText(/Grok 4\.6/).length).toBeGreaterThan(0)
      expect(screen.getByText('思考深度')).toBeInTheDocument()
      const summary = screen.getByText('思考深度').parentElement
      expect(summary?.textContent).toMatch(/高/)
      expect(screen.getByRole('button', { name: '高' })).toBeInTheDocument()
      expect(screen.getByRole('textbox', { name: '搜索模型' })).toBeInTheDocument()
    } finally {
      restore()
    }
  })

  it('窄屏单列 sheet 调参数保持打开并可点「完成」关闭，点选模型自动关闭不遮屏', async () => {
    const restore = stubNarrowViewport(true)
    try {
      const onSelect = vi.fn()
      const { unmount } = render(
        <ModelSelector models={CURSOR_MODELS} selectedId="cursor-grok-4.6-high" onSelect={onSelect} />,
      )
      fireEvent.click(screen.getByRole('button', { name: '选择对话模型' }))
      await screen.findByRole('dialog')
      // 调思考档保持打开
      fireEvent.click(screen.getByRole('button', { name: '中' }))
      expect(onSelect).toHaveBeenCalledWith('cursor-grok-4.6-medium')
      expect(screen.getByRole('dialog')).toBeInTheDocument()
      fireEvent.click(screen.getByTestId('model-picker-done'))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      // 点选模型在手机窄屏单列 sheet 下自动收起不遮屏
      fireEvent.click(screen.getByRole('button', { name: '选择对话模型' }))
      await screen.findByRole('dialog')
      fireEvent.click(screen.getByRole('menuitem', { name: /GLM-5\.2/ }))
      expect(onSelect).toHaveBeenCalledWith('glm-5.2')
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      unmount()

      const onPlainSelect = vi.fn()
      render(<ModelSelector models={MODELS} selectedId="glm-5.2" onSelect={onPlainSelect} />)
      fireEvent.click(screen.getByRole('button', { name: '选择对话模型' }))
      await screen.findByRole('dialog')
      fireEvent.click(screen.getByRole('menuitem', { name: /DeepSeek-V4/ }))
      expect(onPlainSelect).toHaveBeenCalledWith('deepseek-v4')
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    } finally {
      restore()
    }
  })
})

it('OCV5-1385: Gemini Helium 本地和远端入口独立，均展示四个可选档位', async () => {
  const local = 'antigravity-gemini-helium'
  const remote = `${local}-remote`
  const models: PublicModel[] = [
    { id: local, display_name: 'Gemini Helium (Antigravity)', engine: 'antigravity', placement: 'local' },
    { id: remote, display_name: 'Gemini Helium 远端', engine: 'antigravity', placement: 'remote_pool' },
  ]
  const onSelect = vi.fn()
  const onSelectEffort = vi.fn()
  for (const id of [local, remote]) {
    const { unmount } = render(
      <ModelSelector
        models={models}
        selectedId={id}
        onSelect={onSelect}
        effortSupported={modelReasoningPolicy(id).supported}
        effortActive="high"
        onSelectEffort={onSelectEffort}
      />,
    )
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    await screen.findAllByRole('menuitem')
    const target = id === local ? remote : local
    const row = document.querySelector(`[data-model-id="${target}"]`)
    expect(row).toHaveTextContent('Gemini Helium')
    for (const effort of ['low', 'medium', 'high', 'xhigh']) {
      expect(document.querySelector(`[data-effort="${effort}"]`)).not.toBeNull()
    }
    expect(document.querySelector('[data-effort="max"]')).toBeNull()
    fireEvent.click(row!)
    expect(onSelect).toHaveBeenLastCalledWith(target)
    unmount()
  }
})

describe('ModelSelector Box Claude 走平台思考档位(OCV5-378)', () => {
  const BOX: PublicModel[] = [
    { id: 'box-claude-haiku-5-5', display_name: 'Claude Haiku 5.5', engine: 'ccb',
      supported_efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'glm-5.2', display_name: 'GLM-5.2' },
  ]

  it('catalog 路由到 Box 模型路线(engine ccb)时显示「思考档位」,选档上抛', async () => {
    const onSelectEffort = vi.fn()
    render(
      <ModelSelector
        models={BOX}
        selectedId="box-claude-haiku-5-5"
        onSelect={() => {}}
        effortSupported={['low', 'medium', 'high', 'xhigh', 'max']}
        effortActive="high"
        onSelectEffort={onSelectEffort}
      />,
    )
    const trigger = screen.getByRole('button', { name: '选择对话模型' })
    expect(trigger).toHaveTextContent('Claude Haiku 5.5')
    expect(screen.getByTestId('model-trigger-tier')).toHaveTextContent(
      EFFORT_OPTIONS.find((o) => o.value === 'high')!.label,
    )
    openMenu(trigger)
    await screen.findAllByRole('menuitem')
    for (const effort of ['follow', 'low', 'medium', 'high', 'xhigh', 'max']) {
      expect(document.querySelector(`[data-effort="${effort}"]`)).not.toBeNull()
    }
    fireEvent.click(document.querySelector('[data-effort="low"]')!)
    expect(onSelectEffort).toHaveBeenCalledWith('low')
  })

  it('同一 id 仍由 catalog 路由到 Cursor 引擎时,保持 Cursor 家族行为(不出平台档位)', async () => {
    render(
      <ModelSelector
        models={[{ ...BOX[0]!, engine: 'cursor', supported_efforts: [] }, BOX[1]!]}
        selectedId="box-claude-haiku-5-5"
        onSelect={() => {}}
        effortSupported={[]}
        onSelectEffort={() => {}}
      />,
    )
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    await screen.findAllByRole('menuitem')
    expect(document.querySelector('[data-effort]')).toBeNull()
  })
})

describe('ModelSelector OCV5-434 / OCV5-798 GPT 速度档位(turn 级 serviceTier,默认关)', () => {
  const GPT_MODELS: PublicModel[] = [
    { id: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol' },
    { id: 'gpt-6.2-astra', display_name: 'GPT-6.2 Astra' },
    { id: 'gpt-6-luna', display_name: 'GPT-6 Luna' },
    { id: 'gpt-6-luna-remote', display_name: 'GPT-6 Luna (Remote)' },
    { id: 'opencode-gpt-6-luna', display_name: 'GPT-6 Luna (OpenCode)' },
    { id: 'opencode-grok-4.7', display_name: 'Grok 4.7' },
    { id: 'glm-5.2', display_name: 'GLM-5.2' },
  ]

  it('gpt-6.2-sol 显示标准 / Fast(2×) / Ultrafast(6×) 并正确上抛档位', async () => {
    const onSelectServiceTier = vi.fn()
    render(
      <ModelSelector
        models={GPT_MODELS}
        selectedId="gpt-6.2-sol"
        onSelect={() => {}}
        serviceTier="fast"
        onSelectServiceTier={onSelectServiceTier}
      />,
    )
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    await screen.findAllByRole('menuitem')
    const fast = document.querySelector('[data-gpt-fast="true"]')
    const ultra = document.querySelector('[data-gpt-ultrafast="true"]')
    expect(fast).toHaveTextContent('Fast')
    expect(ultra).toHaveTextContent('Ultrafast')
    expect(fast?.textContent).toContain('按 2× 计费')
    expect(fast).toHaveAttribute('aria-pressed', 'true')
    expect(fast).toHaveAttribute('data-active', 'true')
    expect(screen.getByTestId('model-picker-speed-slider')).toHaveAttribute('data-slider-index', '1')
    expect(ultra?.textContent).toContain('按 6× 计费')
    expect(ultra).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(ultra!)
    expect(onSelectServiceTier).toHaveBeenCalledWith('ultrafast')
    // 双栏带执行参数面板保持打开，无需重开即可继续切换标准档
    expect(screen.getByTestId('model-picker-two-col')).toBeInTheDocument()
    fireEvent.click(document.querySelector('[data-gpt-fast="false"]')!)
    expect(onSelectServiceTier).toHaveBeenCalledWith(null)
    fireEvent.click(screen.getByTestId('model-picker-done'))
    await waitFor(() => expect(screen.queryByTestId('model-picker-two-col')).toBeNull())
  })

  it('gpt-6.2-astra 与 OpenCode Go Luna 仅显示 Fast(2×),且切到不支持 ultrafast 的模型时回落标准勾选', async () => {
    for (const id of ['gpt-6.2-astra', 'gpt-6-luna', 'opencode-gpt-6-luna']) {
      cleanup()
      render(
        <ModelSelector
          models={GPT_MODELS}
          selectedId={id}
          onSelect={() => {}}
          serviceTier="ultrafast"
          onSelectServiceTier={() => {}}
        />,
      )
      openMenu(screen.getByRole('button', { name: '选择对话模型' }))
      await screen.findAllByRole('menuitem')
      const std = document.querySelector('[data-gpt-fast="false"]')
      const fast = document.querySelector('[data-gpt-fast="true"]')
      expect(fast?.textContent).toContain('按 2× 计费')
      expect(std).toHaveAttribute('aria-pressed', 'true')
      expect(std).toHaveAttribute('data-active', 'true')
      expect(screen.getByTestId('model-picker-speed-slider')).toHaveAttribute('data-slider-index', '0')
      expect(document.querySelector('[data-gpt-ultrafast]')).toBeNull()
    }
  })

  it('顶栏触发按钮与速度菜单联动展示 Fast/Ultrafast 标签及叠加倍率，切到不支持模型或团队模式立即回落', async () => {
    const pricedModels: PublicModel[] = [
      { id: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', cost_x: 0.5 },
      { id: 'gpt-6.2-sol-1m', display_name: 'GPT-6.2 Sol 1M', cost_x: 0.8 },
      { id: 'gpt-6.2-astra', display_name: 'GPT-6.2 Astra', cost_x: 4.1 },
      { id: 'opencode-gpt-6-luna', display_name: 'GPT-6 Luna (OpenCode)' },
    ]
    const view = render(
      <ModelSelector
        models={pricedModels}
        selectedId="gpt-6.2-sol"
        onSelect={() => {}}
        effortSupported={['low', 'medium', 'high']}
        effortActive="high"
        onSelectEffort={() => {}}
        serviceTier="ultrafast"
        onSelectServiceTier={() => {}}
      />,
    )
    let trigger = screen.getByRole('button', { name: '选择对话模型' })
    expect(screen.getByTestId('model-trigger-tier').textContent).toContain('高 · Ultrafast')
    expect(trigger.textContent).toContain('x3.0')

    openMenu(trigger)
    await screen.findAllByRole('menuitem')
    expect(document.querySelector('[data-gpt-fast="false"]')?.textContent).toContain('x0.5')
    expect(document.querySelector('[data-gpt-fast="true"]')?.textContent).toContain('x1.0')
    expect(document.querySelector('[data-gpt-ultrafast="true"]')?.textContent).toContain('x3.0')

    view.rerender(
      <ModelSelector
        models={pricedModels}
        selectedId="gpt-6.2-sol"
        onSelect={() => {}}
        effortSupported={['low', 'medium', 'high']}
        effortActive="high"
        onSelectEffort={() => {}}
        serviceTier="fast"
        onSelectServiceTier={() => {}}
      />,
    )
    expect(screen.getByTestId('model-trigger-tier').textContent).toContain('高 · Fast')
    expect(trigger.textContent).toContain('x1.0')

    view.rerender(
      <ModelSelector
        models={pricedModels}
        selectedId="gpt-6.2-sol"
        onSelect={() => {}}
        effortSupported={['low', 'medium', 'high']}
        effortActive="high"
        onSelectEffort={() => {}}
        serviceTier={null}
        onSelectServiceTier={() => {}}
      />,
    )
    expect(screen.getByTestId('model-trigger-tier').textContent).toContain('高')
    expect(screen.getByTestId('model-trigger-tier').textContent).not.toContain('Fast')
    expect(trigger.textContent).toContain('x0.5')

    view.rerender(
      <ModelSelector
        models={pricedModels}
        selectedId="gpt-6.2-sol-1m"
        onSelect={() => {}}
        serviceTier="ultrafast"
        onSelectServiceTier={() => {}}
      />,
    )
    expect(screen.getByTestId('model-trigger-tier').textContent).toContain('Ultrafast')
    expect(trigger.textContent).toContain('x4.8')

    view.rerender(
      <ModelSelector
        models={pricedModels}
        selectedId="gpt-6.2-astra"
        onSelect={() => {}}
        serviceTier="ultrafast"
        onSelectServiceTier={() => {}}
      />,
    )
    expect(screen.queryByTestId('model-trigger-tier')).toBeNull()
    expect(trigger.textContent).toContain('x4.1')

    view.rerender(
      <ModelSelector
        models={pricedModels}
        selectedId="gpt-6.2-sol"
        onSelect={() => {}}
        collabMode="team"
        serviceTier="ultrafast"
        onSelectServiceTier={() => {}}
      />,
    )
    trigger = screen.getByRole('button', { name: '选择对话模型', hidden: true })
    expect(screen.getByTestId('model-trigger-tier').textContent).toContain('Ultrafast')
    expect(screen.getByTestId('model-trigger-collab-badge')).toHaveTextContent('圆桌')

    view.rerender(
      <ModelSelector
        models={pricedModels}
        selectedId="opencode-gpt-6-luna"
        onSelect={() => {}}
        serviceTier="fast"
        onSelectServiceTier={() => {}}
      />,
    )
    expect(screen.getByTestId('model-trigger-tier').textContent).toContain('Fast')
    expect(trigger.textContent).not.toMatch(/x\d/)
  })

  it('OCV5-817: 移动端非标准速度档(Fast/Ultrafast)显式渲染紧凑徽标 model-trigger-speed-mobile', () => {
    const view = render(
      <ModelSelector
        models={GPT_MODELS}
        selectedId="gpt-6.2-sol"
        onSelect={() => {}}
        serviceTier="fast"
        onSelectServiceTier={() => {}}
      />,
    )
    expect(screen.getByTestId('model-trigger-speed-mobile')).toHaveTextContent('Fast 2×')
    view.rerender(
      <ModelSelector
        models={GPT_MODELS}
        selectedId="gpt-6.2-sol"
        onSelect={() => {}}
        serviceTier="ultrafast"
        onSelectServiceTier={() => {}}
      />,
    )
    expect(screen.getByTestId('model-trigger-speed-mobile')).toHaveTextContent('Ultrafast 6×')
    view.rerender(
      <ModelSelector
        models={GPT_MODELS}
        selectedId="gpt-6.2-sol"
        onSelect={() => {}}
        serviceTier={null}
        onSelectServiceTier={() => {}}
      />,
    )
    expect(screen.queryByTestId('model-trigger-speed-mobile')).toBeNull()
  })

  it.each([
    ['gpt-6.3-astra-remote', true, true, false],
    ['gpt-6.2-sol-remote', true, false, true],
    ['gpt-6-luna-remote', false, false, false],
  ] as const)('云端远端 Codex 按实际能力显示思考和高级参数，不串用本地上下文：%s', async (id, ultra, persistent, ultrafast) => {
    const model: PublicModel = {
      id, engine: 'codex', placement: 'remote_pool', supported_efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      remote_codex_options: { ultra, persistent, service_tiers: ultrafast ? ['fast', 'ultrafast'] : ['fast'] },
    }
    const onSelect = vi.fn()
    const onEffort = vi.fn()
    const onSpeed = vi.fn()
    function Picker() {
      const control = usePersistentTurn('web-remote', id, canRunPersistent(model, 'solo'), vi.fn())
      return control.wrap(<ModelSelector open models={[model, { id: 'gpt-6.3-astra' }, { id: 'gpt-6.3-astra-1m' }]}
        selectedId={id} onSelect={onSelect} onSelectServiceTier={onSpeed}
        effortSupported={sessionEffortsFor(model, { enabled: true, mode: 'solo' })} onSelectEffort={onEffort} />)
    }
    render(<Picker />)
    const advanced = await screen.findByTestId('model-picker-advanced-section')
    if (!advanced.hasAttribute('open')) fireEvent.click(screen.getByTestId('model-picker-advanced-toggle'))
    const effort = screen.getByTestId('model-picker-effort-slider')
    expect(Array.from(effort.querySelectorAll('[data-effort]'), node => node.getAttribute('data-effort')))
      .toEqual(['follow', 'low', 'medium', 'high', 'xhigh', 'max', ...(ultra ? ['ultra'] : [])])
    fireEvent.click(document.querySelector(ultra ? '[data-effort="ultra"]' : '[data-effort="max"]')!)
    expect(onEffort).toHaveBeenCalledWith(ultra ? 'ultra' : 'max')
    expect(Boolean(advanced.querySelector('[data-gpt-ultrafast]'))).toBe(ultrafast)
    expect(advanced.textContent?.includes('持续模式')).toBe(persistent)
    expect(screen.queryByTestId('model-picker-context-slider')).toBeNull()
    fireEvent.click(advanced.querySelector('[data-service-tier="fast"]')!)
    expect(onSpeed).toHaveBeenCalledWith('fast')
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('远端未授权档位和本机执行环境不沿用历史加速选择', async () => {
    const model: PublicModel = {
      id: 'gpt-6.2-sol-remote', engine: 'codex', placement: 'remote_pool',
      remote_codex_options: { ultra: true, persistent: false, service_tiers: ['fast'] },
    }
    const props = { models: [model], selectedId: model.id, onSelect: vi.fn(), onSelectServiceTier: vi.fn() }
    const view = render(<ModelSelector {...props} open serviceTier="ultrafast" />)
    expect(await screen.findByTestId('model-picker-speed-slider')).toHaveAttribute('data-slider-index', '0')
    expect(document.querySelector('[data-gpt-ultrafast]')).toBeNull()
    expect(screen.queryByTestId('model-trigger-speed-mobile')).toBeNull()
    view.rerender(<ModelSelector {...props} open serviceTier="fast" executionEnv="desktop" />)
    expect(screen.queryByTestId('model-picker-speed-slider')).toBeNull()
    expect(screen.queryByTestId('model-trigger-speed-mobile')).toBeNull()
  })

  it('缺少执行能力证明的远端 Codex 与非加速模型不渲染速度段', async () => {
    for (const id of ['gpt-6-luna-remote', 'opencode-grok-4.7', 'glm-5.2']) {
      cleanup()
      render(<ModelSelector models={GPT_MODELS} selectedId={id} onSelect={() => {}} onSelectServiceTier={() => {}} />)
      openMenu(screen.getByRole('button', { name: '选择对话模型' }))
      await screen.findAllByRole('menuitem')
      expect(document.querySelector('[data-gpt-fast]')).toBeNull()
      expect(document.querySelector('[data-gpt-ultrafast]')).toBeNull()
    }
  })
})

describe('OCV5-504 自选档说明保持默认与目录价格权威', () => {
  it('Grok 两档各自展示目录倍率，目录更新立即生效且不会自动选档', async () => {
    const models: PublicModel[] = [
      { id: 'grok-build', display_name: 'Grok 4.7', cost_x: 3.4 },
      { id: 'grok-build-fast', display_name: 'Grok 4.7 Fast', cost_x: 6.8 },
    ]
    const onSelect = vi.fn()
    const view = render(<ModelSelector models={models} selectedId="grok-build" onSelect={onSelect} />)
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    await screen.findAllByRole('menuitem')
    expect(document.querySelector('[data-fast="false"]')).toHaveTextContent('3.4')
    expect(document.querySelector('[data-fast="true"]')).toHaveTextContent('6.8')
    expect(onSelect).not.toHaveBeenCalled()
    view.rerender(<ModelSelector models={[models[0]!, { ...models[1]!, cost_x: 9.1 }]}
      selectedId="grok-build" onSelect={onSelect} />)
    expect(document.querySelector('[data-fast="true"]')).toHaveTextContent('9.1')
    fireEvent.click(document.querySelector('[data-fast="true"]')!)
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('grok-build-fast')
  })

  it('未知价格不制造倍率，跟随档只发送null，未选择时不修改默认', async () => {
    const onSelectEffort = vi.fn()
    render(<ModelSelector models={[
      { id: 'grok-build', display_name: 'Grok 4.7' },
      { id: 'grok-build-fast', display_name: 'Grok 4.7 Fast' },
    ]} selectedId="grok-build" onSelect={() => {}}
      effortSupported={['low', 'high']} effortActive={null} onSelectEffort={onSelectEffort} />)
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    await screen.findAllByRole('menuitem')
    expect(document.querySelector('[data-fast="true"]')?.textContent).toBe('Fast')
    expect(document.querySelector('[data-effort="medium"]')).toBeNull()
    expect(onSelectEffort).not.toHaveBeenCalled()
    expect(screen.getByText('较低档偏重响应速度，较高档偏重复杂任务。')).toBeInTheDocument()
    fireEvent.click(document.querySelector('[data-effort="follow"]')!)
    expect(onSelectEffort).toHaveBeenCalledExactlyOnceWith(null)
  })
})

function stubViewport({ width, height }: { width: number; height: number }) {
  const original = window.matchMedia
  window.matchMedia = ((query: string) => {
    let matches = false
    const minW = query.match(/\(min-width:\s*(\d+(?:\.\d+)?)px\)/)
    const maxW = query.match(/\(max-width:\s*(\d+(?:\.\d+)?)px\)/)
    const maxH = query.match(/\(max-height:\s*(\d+(?:\.\d+)?)px\)/)
    if (minW) matches = width >= Number(minW[1])
    else if (maxW) matches = width <= Number(maxW[1])
    else if (maxH) matches = height <= Number(maxH[1])
    return {
      matches,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    } as MediaQueryList
  }) as typeof window.matchMedia
  return () => {
    window.matchMedia = original
  }
}

describe('ModelSelector OCV5-820 响应式根治（<640 Sheet / ≥640 双栏 / ≤560 矮屏 2-Tab）', () => {
  const FULL_MODELS: PublicModel[] = [
    { id: 'glm-5.2', display_name: 'GLM-5.2', cost_x: 0.5 },
    { id: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', cost_x: 0.5 },
    { id: 'gpt-6.2-sol-1m', display_name: 'GPT-6.2 Sol', cost_x: 0.8 },
    { id: 'gpt-6.2-astra', display_name: 'GPT-6.2 Astra', cost_x: 4.1 },
    { id: 'gpt-6.2-astra-1m', display_name: 'GPT-6.2 Astra', cost_x: 6.1 },
    { id: 'deepseek-v4', display_name: 'DeepSeek-V4', cost_x: 0.3 },
  ]

  it('手机 <640px（390×844）：固定双区 BottomSheet（中区独立滚模型列表 + 底部参数坞），移除 sm:hidden', async () => {
    const restore = stubViewport({ width: 390, height: 844 })
    try {
      const onSelectServiceTier = vi.fn()
      const onSelectEffort = vi.fn()
      render(
        <ModelSelector
          models={FULL_MODELS}
          selectedId="gpt-6.2-sol"
          onSelect={() => {}}
          serviceTier="fast"
          onSelectServiceTier={onSelectServiceTier}
          effortSupported={['low', 'medium', 'high']}
          effortActive="high"
          onSelectEffort={onSelectEffort}
        />,
      )
      fireEvent.click(screen.getByRole('button', { name: '选择对话模型' }))
      const dialog = await screen.findByRole('dialog')
      expect(dialog.className).toContain('model-picker-sheet')
      expect(dialog.className).not.toContain('sm:hidden')
      expect(dialog.previousElementSibling?.className ?? '').not.toContain('sm:hidden')

      const scroll = screen.getByTestId('model-picker-sheet-scroll')
      expect(scroll.className).toContain('min-h-0')
      expect(scroll.className).toContain('flex-1')
      expect(scroll.className).toContain('overflow-y-auto')
      expect(scroll.textContent).toContain('GPT-6.2-Sol')
      expect(scroll.textContent).toContain('GPT-6.2-Astra')
      expect(scroll.textContent).toContain('DeepSeek-V4')

      const dock = screen.getByTestId('model-picker-extras-dock')
      expect(dock.className).toContain('shrink-0')
      expect(dock.textContent).toContain('速度')
      expect(dock.textContent).toContain('上下文')
      expect(dock.textContent).toContain('思考深度')
      fireEvent.click(dock.querySelector('[data-gpt-ultrafast="true"]')!)
      expect(onSelectServiceTier).toHaveBeenCalledWith('ultrafast')
    } finally {
      restore()
    }
  })

  it('折叠屏/平板/桌面 ≥640px 且 >560px（768×700）：左右双栏 Popover，左栏 min-h-[14rem] 防坍塌，右栏参数 + 倍率摘要', async () => {
    const restore = stubViewport({ width: 768, height: 700 })
    try {
      const onSelectEffort = vi.fn()
      const onSelectServiceTier = vi.fn()
      render(
        <ModelSelector
          models={FULL_MODELS}
          selectedId="gpt-6.2-sol"
          onSelect={() => {}}
          serviceTier="ultrafast"
          onSelectServiceTier={onSelectServiceTier}
          effortSupported={['low', 'medium', 'high']}
          effortActive="high"
          onSelectEffort={onSelectEffort}
        />,
      )
      openMenu(screen.getByRole('button', { name: '选择对话模型' }))
      const twoCol = await screen.findByTestId('model-picker-two-col')
      expect(twoCol.className).toContain('model-picker-popover')
      expect(twoCol.className).toContain('w-[min(536px,calc(100vw-24px))]')

      const listCol = screen.getByTestId('model-picker-list-col')
      expect(listCol.className).toContain('min-h-[14rem]')
      expect(listCol.textContent).toContain('GPT-6.2-Astra')
      expect(listCol.textContent).toContain('DeepSeek-V4')
      const astraRow = listCol.querySelector('[data-model-id="gpt-6.2-astra"]')
      expect(astraRow?.className).toContain('min-h-8')

      const extrasCol = screen.getByTestId('model-picker-extras-col')
      expect(extrasCol.className).toContain('min-h-[14rem]')
      expect(screen.getByTestId('model-picker-active-cost')).toHaveTextContent('x3.0')
      expect(screen.getByTestId('model-picker-active-cost')).toHaveClass('tabular-nums')

      fireEvent.click(extrasCol.querySelector('[data-effort="low"]')!)
      expect(onSelectEffort).toHaveBeenCalledWith('low')
    } finally {
      restore()
    }
  })

  it('平板/桌面 ≥640px 无任何 extras 参数时优雅回退单栏 Popover', async () => {
    const restore = stubViewport({ width: 1024, height: 768 })
    try {
      render(<ModelSelector models={FULL_MODELS} selectedId="glm-5.2" onSelect={() => {}} />)
      openMenu(screen.getByRole('button', { name: '选择对话模型' }))
      const singleCol = await screen.findByTestId('model-picker-single-col')
      expect(singleCol.className).toContain('model-picker-popover')
      expect(screen.queryByTestId('model-picker-two-col')).toBeNull()
      expect(singleCol.textContent).toContain('DeepSeek-V4')
    } finally {
      restore()
    }
  })

  it('矮屏/横屏手机 ≤560px（844×390，宽度 ≥640px）：自动切入无 sm:hidden 的 Sheet + 顶部 2-Tab [模型 | 执行参数]', async () => {
    const restore = stubViewport({ width: 844, height: 390 })
    try {
      const onSelect = vi.fn()
      const onSelectServiceTier = vi.fn()
      render(
        <ModelSelector
          models={FULL_MODELS}
          selectedId="gpt-6.2-sol"
          onSelect={onSelect}
          serviceTier="fast"
          onSelectServiceTier={onSelectServiceTier}
          effortSupported={['low', 'medium', 'high']}
          effortActive="medium"
          onSelectEffort={() => {}}
        />,
      )
      // 横屏 ≥640px 但高度 ≤560px 走 click 打开 Sheet（而非 DropdownMenu）
      fireEvent.click(screen.getByRole('button', { name: '选择对话模型' }))
      const dialog = await screen.findByRole('dialog')
      expect(dialog.className).toContain('model-picker-sheet')
      expect(dialog.className).toContain('model-picker-sheet-short')
      // 关键防坑：绝不能带 sm:hidden，否则 ≥640px 横屏手机会被 CSS display:none 隐藏！
      expect(dialog.className).not.toContain('sm:hidden')
      expect(dialog.previousElementSibling?.className ?? '').not.toContain('sm:hidden')

      // 默认落「模型」Tab，列表完整可见且可点选
      const modelsTab = screen.getByTestId('model-picker-tab-models')
      const extrasTab = screen.getByTestId('model-picker-tab-extras')
      expect(modelsTab).toHaveAttribute('aria-selected', 'true')
      expect(extrasTab).toHaveAttribute('aria-selected', 'false')
      expect(screen.getByTestId('model-picker-sheet-scroll').textContent).toContain('DeepSeek-V4')
      expect(screen.queryByTestId('model-picker-extras-panel')).toBeNull()

      // 切到「执行参数」Tab，速度 / 上下文 / 思考档位完整可控
      fireEvent.click(extrasTab)
      expect(modelsTab).toHaveAttribute('aria-selected', 'false')
      expect(extrasTab).toHaveAttribute('aria-selected', 'true')
      const extrasPanel = screen.getByTestId('model-picker-extras-panel')
      expect(extrasPanel.textContent).toContain('速度')
      expect(extrasPanel.textContent).toContain('上下文')
      expect(extrasPanel.textContent).toContain('思考深度')
      fireEvent.click(extrasPanel.querySelector('[data-gpt-ultrafast="true"]')!)
      expect(onSelectServiceTier).toHaveBeenCalledWith('ultrafast')
      expect(screen.getByRole('dialog')).toBeInTheDocument()
      fireEvent.click(screen.getByTestId('model-picker-done'))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

      // 再次打开自动重置回「模型」Tab，保证首屏必见模型列表
      fireEvent.click(screen.getByRole('button', { name: '选择对话模型' }))
      await screen.findByRole('dialog')
      expect(screen.getByTestId('model-picker-tab-models')).toHaveAttribute('aria-selected', 'true')
      fireEvent.click(screen.getByRole('menuitem', { name: /DeepSeek-V4/ }))
      expect(onSelect).toHaveBeenCalledWith('deepseek-v4')
    } finally {
      restore()
    }
  })

  it('OCV5-831：手机紧凑胶囊自动去除末尾括号来源后缀，桌面触发器、title 与模型选择面板保留完整名称', async () => {
    const antigravityModels: PublicModel[] = [
      { id: 'gemini-4-neon-ag', display_name: 'Gemini 4 Neon (Antigravity)', cost_x: 2.7 },
      { id: 'glm-5.2', display_name: 'GLM-5.2' },
    ]
    expect(compactMobileModelLabel('Gemini 4 Neon (Antigravity)')).toBe('Gemini 4 Neon')

    render(
      <ModelSelector
        models={antigravityModels}
        selectedId="gemini-4-neon-ag"
        onSelect={() => {}}
      />,
    )
    const trigger = screen.getByRole('button', { name: '选择对话模型' })
    expect(trigger).toHaveAttribute('title', 'Gemini 4 Neon (Antigravity)')
    const mobileSpan = screen.getByTestId('model-trigger-label-mobile')
    expect(mobileSpan).toHaveTextContent('Gemini 4 Neon')
    expect(mobileSpan).toHaveClass('sm:hidden')
    expect(trigger.textContent).toContain('Gemini 4 Neon (Antigravity)')
    expect(trigger.textContent).toContain('2.7')

    openMenu(trigger)
    const items = await screen.findAllByRole('menuitem')
    expect(items.some((i) => i.textContent?.includes('Gemini 4 Neon (Antigravity)'))).toBe(true)
  })
})

describe('ModelSelector OCV5-836 现代品牌徽标、去刷屏名称清洗与家族分组', () => {
  const ATELIER_MODELS: PublicModel[] = [
    { id: 'gemini-4-neon-ag', display_name: 'Gemini 4 Neon (Antigravity)', cost_x: 2.7 },
    { id: 'gemini-4-flash-ag', display_name: 'Gemini 4 Flash (Antigravity)', cost_x: 0.9 },
    { id: 'claude-opus-5.5-ag', display_name: 'Claude Opus 5.5 (Antigravity)', cost_x: 5.5 },
    { id: 'claude-sonnet-5.5-remote', display_name: 'Claude Sonnet 5.5 远端 (Antigravity)', cost_x: 3.1 },
    { id: 'orchestrator-carbon-ag', display_name: 'Orchestrator Carbon (Antigravity)', cost_x: 4.2 },
    { id: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', cost_x: 1.5 },
  ]

  it('parseModelDisplayMeta 清洗 (Antigravity) 刷屏后缀并提炼 远端/编排/Go 微标签', () => {
    expect(parseModelDisplayMeta('Gemini 4 Neon (Antigravity)', 'gemini-4-neon-ag')).toEqual({
      raw: 'Gemini 4 Neon (Antigravity)',
      cleanName: 'Gemini 4 Neon',
      tags: [],
    })
    expect(
      parseModelDisplayMeta('Claude Sonnet 5.5 远端 (Antigravity)', 'claude-sonnet-5.5-remote'),
    ).toEqual({
      raw: 'Claude Sonnet 5.5 远端 (Antigravity)',
      cleanName: 'Claude Sonnet 5.5',
      tags: [{ label: '远端', tone: 'info' }],
    })
    expect(
      parseModelDisplayMeta('Orchestrator Carbon (Antigravity)', 'orchestrator-carbon-ag'),
    ).toEqual({
      raw: 'Orchestrator Carbon (Antigravity)',
      cleanName: 'Orchestrator Carbon',
      tags: [{ label: '编排', tone: 'accent' }],
    })
    expect(parseModelDisplayMeta('Kimi K3 (Go)', 'kimi-k3-go')).toEqual({
      raw: 'Kimi K3 (Go)',
      cleanName: 'Kimi K3',
      tags: [{ label: 'Go', tone: 'neutral' }],
    })
    expect(parseModelDisplayMeta('(Antigravity)', 'ag')).toEqual({
      raw: '(Antigravity)',
      cleanName: '(Antigravity)',
      tags: [],
    })
  })

  it('多家族模型自动按家族轻量分组、渲染双色调家族徽标、清洗名称并保留完整 title/sr-only', async () => {
    render(
      <ModelSelector
        models={ATELIER_MODELS}
        selectedId="gemini-4-neon-ag"
        onSelect={() => {}}
        effortSupported={['low', 'medium', 'high']}
        effortActive="high"
        onSelectEffort={() => {}}
      />,
    )
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    await screen.findAllByRole('menuitem')

    // 轻量家族小标题按首现顺序渲染
    const groupHeaders = Array.from(document.querySelectorAll('[data-family-group]')).map((el) =>
      el.getAttribute('data-family-group'),
    )
    expect(groupHeaders).toEqual(['gemini', 'claude', 'orchestrator', 'gpt'])

    // 选中项具备暖陶土呼吸光晕徽标与选中高亮类
    const activeRow = document.querySelector('[data-model-id="gemini-4-neon-ag"]')
    expect(activeRow).toBeTruthy()
    expect(activeRow?.className).toContain('model-picker-row-active')
    expect(activeRow?.querySelector('.oc-breathe-aura')).toBeTruthy()
    expect(activeRow?.getAttribute('title')).toBe('Gemini 4 Neon (Antigravity)')
    expect(activeRow?.querySelector('.sr-only')?.textContent).toBe('Gemini 4 Neon (Antigravity)')

    // 远端 & 编排微标签
    const remoteRow = document.querySelector('[data-model-id="claude-sonnet-5.5-remote"]')
    expect(remoteRow?.querySelector('[data-model-tag="远端"]')).toBeTruthy()
    const orchRow = document.querySelector('[data-model-id="orchestrator-carbon-ag"]')
    expect(orchRow?.querySelector('[data-model-tag="编排"]')).toBeTruthy()

    // 桌面双栏右侧当前模型摘要也带专属呼吸徽标且副名去除了 (Antigravity)
    const summary = screen.getByTestId('model-picker-extras-summary')
    expect(summary.querySelector('.oc-breathe-aura')).toBeTruthy()
    expect(summary.textContent).toContain('Gemini 4 Neon')
    expect(summary.textContent).not.toContain('(Antigravity)')

    // 思考档位采用药丸圆点分段滑块（蓝色进度条 + 白色大圆滑块 + 圆点刻度）且按钮不含生硬对勾 SVG
    const effortSlider = screen.getByTestId('model-picker-effort-slider')
    expect(effortSlider.querySelector('.ms-pill-fill')).toBeTruthy()
    expect(effortSlider.querySelector('.ms-pill-thumb')).toBeTruthy()
    expect(effortSlider.querySelectorAll('.ms-pill-dot')).toHaveLength(4)
    const highBtn = document.querySelector('[data-effort="high"]')
    expect(highBtn).toHaveAttribute('aria-pressed', 'true')
    expect(highBtn).toHaveAttribute('data-active', 'true')
    expect(highBtn?.className).toContain('oc-spring-press')
    expect(highBtn?.querySelector('svg')).toBeNull()
  })

  it('移动端 BottomSheet 顶部展示专属家族呼吸徽标与清洗后的简洁副标', async () => {
    const restore = stubViewport({ width: 390, height: 844 })
    try {
      render(
        <ModelSelector
          models={ATELIER_MODELS}
          selectedId="gemini-4-neon-ag"
          onSelect={() => {}}
          effortSupported={['low', 'medium', 'high']}
          effortActive="high"
          onSelectEffort={() => {}}
        />,
      )
      fireEvent.click(screen.getByRole('button', { name: '选择对话模型' }))
      await screen.findByRole('dialog')

      const sheetIcon = screen.getByTestId('model-picker-sheet-icon')
      expect(sheetIcon.className).toContain('oc-breathe-aura')
      expect(sheetIcon.querySelector('svg')).toBeTruthy()

      const subtitle = screen.getByTestId('model-picker-sheet-subtitle')
      expect(subtitle.textContent).toContain('Gemini 4 Neon')
      expect(subtitle.textContent).not.toContain('(Antigravity)')
      expect(subtitle).toHaveAttribute('title', 'Gemini 4 Neon (Antigravity)')
    } finally {
      restore()
    }
  })
})

describe('ModelSelector OCV5-843 蜂群模式集成（列表微标 + 参数区协作模式 + 顶栏胶囊激活态）', () => {
  const SWARM_MODELS: PublicModel[] = [
    { id: 'antigravity-gemini-4-neon', display_name: 'Gemini 4 Neon (Antigravity)', engine: 'antigravity', cost_x: 2.7 },
    { id: 'antigravity-orchestrator-neon', display_name: 'Orchestrator Neon (Antigravity)', engine: 'antigravity', cost_x: 4.5 },
    { id: 'antigravity-claude-opus-5.5', display_name: 'Claude Opus 5.5 (Antigravity)', engine: 'antigravity', cost_x: 2.1 },
    { id: 'claude-opus-5.5', display_name: 'Claude Opus 5.5', engine: 'ccb', cost_x: 6.1 },
    { id: 'gpt-6.2-astra', display_name: 'GPT-6.2-Astra', engine: 'codex', cost_x: 4.1 },
  ]

  it('仅 Antigravity 模型行展示只读蜂群微标，同名双 Claude Opus 5.5 一眼可辨；协作模式点击不关闭面板', async () => {
    const onSelectSwarmMode = vi.fn()
    render(
      <ModelSelector
        models={SWARM_MODELS}
        selectedId="antigravity-orchestrator-neon"
        onSelect={() => {}}
        swarmSupported
        swarmMode={false}
        onSelectSwarmMode={onSelectSwarmMode}
      />,
    )

    // 即使 Orchestrator 无思考档位，也应进入桌面双栏并展示协作模式
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    await screen.findByTestId('model-picker-two-col')

    const agClaudeRow = document.querySelector('[data-model-id="antigravity-claude-opus-5.5"]')
    const nativeClaudeRow = document.querySelector('[data-model-id="claude-opus-5.5"]')
    expect(agClaudeRow?.querySelector('[data-testid="model-row-swarm-capable"]')).toBeTruthy()
    expect(nativeClaudeRow?.querySelector('[data-testid="model-row-swarm-capable"]')).toBeNull()

    const swarmSection = screen.getByTestId('model-picker-swarm-section')
    expect(swarmSection.textContent).toContain('协作方式')
    expect(swarmSection.textContent).toContain('多位助手并行分工')

    const swarmPill = document.querySelector('[data-swarm-mode="swarm"]') as HTMLButtonElement
    const soloPill = document.querySelector('[data-swarm-mode="solo"]') as HTMLButtonElement
    expect(soloPill).toHaveAttribute('aria-pressed', 'true')
    expect(swarmPill).toHaveAttribute('aria-pressed', 'false')

    fireEvent.click(swarmPill)
    expect(onSelectSwarmMode).toHaveBeenCalledWith(true)
    // 切换协作模式不关闭面板
    expect(screen.getByTestId('model-picker-two-col')).toBeInTheDocument()
  })

  it('开启蜂群态时顶栏触发器呈现暖陶土激活态、双端可见图标、桌面蜂群微徽标与运行态属性同步（无闪烁红点）；团队模式时隐藏', async () => {
    const { rerender } = render(
      <ModelSelector
        models={SWARM_MODELS}
        selectedId="antigravity-gemini-4-neon"
        onSelect={() => {}}
        effortSupported={['low', 'medium', 'high']}
        effortActive="high"
        onSelectEffort={() => {}}
        swarmSupported
        swarmMode
        swarmRunning
        onSelectSwarmMode={() => {}}
      />,
    )

    const trigger = screen.getByRole('button', { name: '选择对话模型' })
    expect(trigger).toHaveAttribute('data-swarm-active', 'true')
    expect(trigger).toHaveAttribute('data-swarm-running', 'true')
    expect(trigger.className).toContain('oc-model-trigger-swarm')
    expect(trigger.className).not.toContain('oc-shimmer-sheen')
    expect(screen.getByTestId('model-trigger-swarm-icon')).toBeInTheDocument()
    expect(screen.queryByTestId('model-trigger-swarm-running-dot')).toBeNull()

    const badge = screen.getByTestId('model-trigger-swarm-badge')
    expect(badge).toHaveTextContent('蜂群')
    expect(badge.className).toContain('inline-flex')
    expect(badge.className).not.toContain('hidden')

    openMenu(trigger)
    await screen.findByTestId('model-picker-two-col')
    expect(screen.getByTestId('model-picker-extras-swarm-tag')).toHaveTextContent('蜂群')
    expect(screen.getByTestId('model-picker-swarm-running-hint')).toHaveTextContent('当前蜂群运行中')

    // 切换为团队模式（四态互斥）：不再展示蜂群样式，改展示「团队」微标
    rerender(
      <ModelSelector
        models={SWARM_MODELS}
        selectedId="antigravity-gemini-4-neon"
        onSelect={() => {}}
        collabMode="team"
        onSelectCollabMode={() => {}}
        swarmSupported
        swarmMode={false}
        swarmRunning
      />,
    )
    expect(screen.getByRole('button', { name: '选择对话模型', hidden: true })).not.toHaveAttribute('data-swarm-active')
    expect(screen.queryByTestId('model-trigger-swarm-badge')).toBeNull()
    expect(screen.getByTestId('model-trigger-collab-badge')).toHaveTextContent('圆桌')
  })

  it.each([1280, 390])('旧蜂群偏好与模型不兼容时，%i px 面板与实际发送一致，允许明确保存单人', async (width) => {
    const restore = stubViewport({ width, height: 844 })
    const onSelectCollabMode = vi.fn()
    const onCollabAsDefaultChange = vi.fn()
    const picker = (mode: 'swarm' | 'solo') => (
      <ModelSelector
        models={SWARM_MODELS}
        selectedId="gpt-6.2-astra"
        onSelect={vi.fn()}
        collabMode={mode}
        onSelectCollabMode={onSelectCollabMode}
        onCollabAsDefaultChange={onCollabAsDefaultChange}
        swarmSupported={false}
        open
      />
    )
    try {
      const { rerender } = render(picker('swarm'))
      const segment = await screen.findByTestId('model-picker-collab-segments')
      const solo = segment.querySelector<HTMLButtonElement>('[data-collab-mode="solo"]')!
      const swarm = segment.querySelector('[data-collab-mode="swarm"]')
      expect(solo).toHaveAttribute('aria-pressed', 'false')
      expect(solo).toHaveAttribute('data-fallback-solo', 'true')
      expect(swarm).toBeDisabled()
      expect(swarm).toHaveAttribute('aria-pressed', 'false')
      expect(screen.queryByTestId('model-trigger-swarm-badge')).toBeNull()
      expect(screen.queryByTestId('model-picker-extras-swarm-tag')).toBeNull()
      expect(screen.queryByTestId('model-picker-sheet-swarm-tag')).toBeNull()
      expect(screen.queryByTestId('model-picker-swarm-tiering-hint')).toBeNull()
      expect(screen.getByTestId('model-picker-swarm-unsupported-hint')).toHaveTextContent('按单人发送')
      const asDefaultCheckbox = screen.getByLabelText('同时设为新对话的默认协作方式')
      expect(asDefaultCheckbox).toBeEnabled()
      expect(onSelectCollabMode).not.toHaveBeenCalled()
      expect(onCollabAsDefaultChange).not.toHaveBeenCalled()
      fireEvent.click(asDefaultCheckbox)
      expect(onCollabAsDefaultChange).toHaveBeenCalledWith(true)
      fireEvent.click(solo)
      expect(onSelectCollabMode).toHaveBeenCalledWith('solo')
      rerender(picker('solo'))
      expect(solo).toHaveAttribute('aria-pressed', 'true')
      expect(solo).not.toHaveAttribute('data-fallback-solo')
      expect(screen.queryByTestId('model-picker-swarm-unsupported-hint')).toBeNull()
      expect(screen.getByLabelText('同时设为新对话的默认协作方式')).toBeEnabled()
    } finally {
      restore()
    }
  })

  it('OCV5-1053: 统一四态协作方式（单人/顾问/圆桌/蜂群）、顾问型号内联选择与默认复选框、短屏 Tab 完整承载', async () => {
    const onSelectCollabMode = vi.fn()
    const onSelectAdvisorModel = vi.fn()
    const onCollabAsDefaultChange = vi.fn()
    const advisorModels = [
      { id: 'antigravity-gemini-4-carbon', label: 'Gemini 4 Carbon', engine: 'antigravity' },
      { id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', engine: 'codex' },
      { id: 'antigravity-gemini-4-neon', label: 'Gemini 4 Neon', engine: 'antigravity' },
      { id: 'kimi-k2.7-code', label: 'Kimi', engine: 'ccb' },
    ]
    const { rerender } = render(
      <ModelSelector
        models={SWARM_MODELS}
        selectedId="claude-opus-5.5"
        onSelect={() => {}}
        collabMode="solo"
        onSelectCollabMode={onSelectCollabMode}
        advisorModels={advisorModels}
        advisorModel={null}
        onSelectAdvisorModel={onSelectAdvisorModel}
        collabAsDefault={false}
        onCollabAsDefaultChange={onCollabAsDefaultChange}
        swarmSupported={false}
      />,
    )

    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    const section = await screen.findByTestId('model-picker-collab-section')
    expect(section.textContent).toContain('协作方式')

    const soloBtn = section.querySelector('[data-collab-mode="solo"]') as HTMLButtonElement
    const advisorBtn = section.querySelector('[data-collab-mode="advisor"]') as HTMLButtonElement
    const teamBtn = section.querySelector('[data-collab-mode="team"]') as HTMLButtonElement
    const swarmBtn = section.querySelector('[data-collab-mode="swarm"]') as HTMLButtonElement
    expect(soloBtn).toHaveAttribute('aria-pressed', 'true')
    expect(advisorBtn).not.toBeDisabled()
    expect(teamBtn).not.toBeDisabled()
    expect(swarmBtn).toBeDisabled()
    expect(swarmBtn).toHaveAttribute('title', expect.stringContaining('请选择列表中有蜂群图标的模型'))
    expect(swarmBtn.getAttribute('title')).not.toMatch(/Antigravity/i)
    // 触屏/键盘可见的内联禁用原因（不依赖鼠标悬停 title）
    expect(screen.getByTestId('model-picker-swarm-disabled-hint')).toHaveTextContent(
      '当前模型暂不支持蜂群，请选择列表中有蜂群图标的模型',
    )

    fireEvent.click(teamBtn)
    expect(onSelectCollabMode).toHaveBeenCalledWith('team')

    const asDefaultBox = screen.getByLabelText('同时设为新对话的默认协作方式')
    expect(asDefaultBox).toHaveAttribute('data-ui', 'checkbox')
    fireEvent.click(asDefaultBox)
    expect(onCollabAsDefaultChange).toHaveBeenCalledWith(true)

    // 切到团队态：提示当前模型任队长，且由「独立裁判模型」收敛决议（不泄漏内部代号 Carbon）
    rerender(
      <ModelSelector
        models={SWARM_MODELS}
        selectedId="claude-opus-5.5"
        onSelect={() => {}}
        collabMode="team"
        onSelectCollabMode={onSelectCollabMode}
        advisorModels={advisorModels}
        advisorModel={null}
        onSelectAdvisorModel={onSelectAdvisorModel}
        collabAsDefault={false}
        onCollabAsDefaultChange={onCollabAsDefaultChange}
        swarmSupported={false}
      />,
    )
    expect(screen.getByText('多位成员交叉讨论，按各席位实际调用计费。')).toBeInTheDocument()
    expect(screen.queryByText('约 2~4× 计费')).toBeNull()
    expect(document.body.textContent).not.toContain('Carbon 独立裁判')
    expect(document.body.textContent).not.toContain('跨家族')
    expect(screen.queryByText(/队长切换为 GPT-6\.2-Astra/)).toBeNull()

    // 切到顾问态且已配置顾问不在目录：警告并保持空选，不静默选第一项
    rerender(
      <ModelSelector
        models={SWARM_MODELS}
        selectedId="claude-opus-5.5"
        onSelect={() => {}}
        collabMode="advisor"
        onSelectCollabMode={onSelectCollabMode}
        advisorModels={advisorModels}
        advisorModel="MiniMax-M3"
        onSelectAdvisorModel={onSelectAdvisorModel}
        collabAsDefault={false}
        onCollabAsDefaultChange={onCollabAsDefaultChange}
        swarmSupported={false}
      />,
    )
    expect(screen.getByTestId('model-trigger-collab-badge')).toHaveTextContent('顾问')
    expect(screen.queryByText('约 1.2~2× 计费')).toBeNull()
    expect(screen.getByText(/MiniMax-M3 当前不可用/)).toBeInTheDocument()
    const select = screen.getByRole('combobox', { name: '选择顾问型号' })
    expect(select).toHaveAttribute('data-value', '')
    expect(select).toHaveTextContent('请重新选择顾问型号')
    expect(onSelectAdvisorModel).not.toHaveBeenCalled()

    // 展开自定义顾问选择器：仅呈现三强模型（按白名单顺序）+ 能力定位副标题，不渲染 Codex/Antigravity/Pi 内部引擎徽章
    fireEvent.click(select)
    const options = screen.getAllByRole('option')
    expect(options.map((o) => o.getAttribute('data-value'))).toEqual([
      'gpt-6.3-astra',
      'antigravity-gemini-4-neon',
      'antigravity-gemini-4-carbon',
    ])
    expect(screen.getByText('深度审校 · 严苛排错')).toBeInTheDocument()
    expect(screen.getByText('综合主力 · 均衡建议')).toBeInTheDocument()
    expect(screen.getByText('重架构方案 · 高阶推理')).toBeInTheDocument()
    for (const opt of options) {
      expect(opt.textContent).not.toMatch(/\b(Codex|Antigravity|Pi)\b/)
    }
    expect(screen.queryByText(/Kimi/)).toBeNull()

    fireEvent.pointerDown(options[2]!)
    fireEvent.click(options[2]!)
    expect(onSelectAdvisorModel).toHaveBeenCalledWith('antigravity-gemini-4-carbon')
    expect(screen.getByTestId('model-picker-collab-section')).toBeInTheDocument()

    // 已选顾问在触发器上显示干净名称，不带括号引擎后缀
    rerender(
      <ModelSelector
        models={SWARM_MODELS}
        selectedId="claude-opus-5.5"
        onSelect={() => {}}
        collabMode="advisor"
        onSelectCollabMode={onSelectCollabMode}
        advisorModels={advisorModels}
        advisorModel="gpt-6.3-astra"
        onSelectAdvisorModel={onSelectAdvisorModel}
        collabAsDefault={false}
        onCollabAsDefaultChange={onCollabAsDefaultChange}
        swarmSupported={false}
      />,
    )
    const selectedTrigger = screen.getByRole('combobox', { name: '选择顾问型号' })
    expect(selectedTrigger).toHaveTextContent('GPT-6.3-Astra')
    expect(selectedTrigger.textContent).not.toMatch(/（codex）|\(codex\)/i)

    // 切到支持蜂群的 Antigravity 模型后蜂群按钮可点击
    rerender(
      <ModelSelector
        models={SWARM_MODELS}
        selectedId="antigravity-gemini-4-neon"
        onSelect={() => {}}
        collabMode="solo"
        onSelectCollabMode={onSelectCollabMode}
        advisorModels={advisorModels}
        advisorModel={null}
        onSelectAdvisorModel={onSelectAdvisorModel}
        collabAsDefault={false}
        onCollabAsDefaultChange={onCollabAsDefaultChange}
        swarmSupported
      />,
    )
    const enabledSwarmBtn = screen.getByTestId('model-picker-collab-section').querySelector('[data-collab-mode="swarm"]') as HTMLButtonElement
    expect(enabledSwarmBtn).not.toBeDisabled()
    expect(screen.queryByTestId('model-picker-swarm-disabled-hint')).toBeNull()
    fireEvent.click(enabledSwarmBtn)
    expect(onSelectCollabMode).toHaveBeenCalledWith('swarm')

    // 当父引擎不支持顾问或顾问列表为空时，分段控件下方内联展示顾问禁用原因
    rerender(
      <ModelSelector
        models={SWARM_MODELS}
        selectedId="antigravity-gemini-4-neon"
        onSelect={() => {}}
        collabMode="solo"
        onSelectCollabMode={onSelectCollabMode}
        advisorModels={advisorModels}
        advisorConsultParents={['ccb']}
        parentEngine="antigravity"
        advisorConsultParentReason="当前主模型暂不支持开启顾问咨询"
        swarmSupported
      />,
    )
    expect(
      screen.getByTestId('model-picker-collab-section').querySelector('[data-collab-mode="advisor"]'),
    ).toBeDisabled()
    expect(screen.getByTestId('model-picker-advisor-disabled-hint')).toHaveTextContent(
      '当前主模型暂不支持开启顾问咨询',
    )
  })

  it('OCV5-1053: 短屏模式在「执行参数」Tab 内完整承载四态协作方式', async () => {
    const restore = stubViewport({ width: 844, height: 480 })
    const onSelectCollabMode = vi.fn()
    try {
      render(
        <ModelSelector
          models={SWARM_MODELS}
          selectedId="antigravity-gemini-4-neon"
          onSelect={() => {}}
          collabMode="solo"
          onSelectCollabMode={onSelectCollabMode}
          advisorModels={[{ id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', engine: 'codex' }]}
          collabAsDefault={false}
          onCollabAsDefaultChange={() => {}}
          swarmSupported
        />,
      )
      fireEvent.click(screen.getByRole('button', { name: '选择对话模型' }))
      await screen.findByTestId('model-picker-short-tabs')
      fireEvent.click(screen.getByTestId('model-picker-tab-extras'))
      const extrasPanel = await screen.findByTestId('model-picker-extras-panel')
      expect(extrasPanel.querySelector('[data-testid="model-picker-collab-section"]')).toBeTruthy()
      const teamBtn = extrasPanel.querySelector('[data-collab-mode="team"]') as HTMLButtonElement
      fireEvent.click(teamBtn)
      expect(onSelectCollabMode).toHaveBeenCalledWith('team')
    } finally {
      restore()
    }
  })

  it('移动端 BottomSheet 头部副标同步显示蜂群微标签，并在底部参数坞可切换协作模式', async () => {
    const restore = stubViewport({ width: 390, height: 844 })
    const onSelectSwarmMode = vi.fn()
    try {
      render(
        <ModelSelector
          models={SWARM_MODELS}
          selectedId="antigravity-gemini-4-neon"
          onSelect={() => {}}
          swarmSupported
          swarmMode
          onSelectSwarmMode={onSelectSwarmMode}
        />,
      )
      fireEvent.click(screen.getByRole('button', { name: '选择对话模型' }))
      await screen.findByRole('dialog')

      expect(screen.getByTestId('model-picker-sheet-swarm-tag')).toHaveTextContent('蜂群')
      const dock = screen.getByTestId('model-picker-extras-dock')
      const soloBtn = dock.querySelector('[data-swarm-mode="solo"]') as HTMLButtonElement
      fireEvent.click(soloBtn)
      expect(onSelectSwarmMode).toHaveBeenCalledWith(false)
      expect(screen.getByRole('dialog')).toBeInTheDocument()
    } finally {
      restore()
    }
  })

  it('非支持蜂群的模型在单栏与双栏执行参数面板内均不展示「不支持蜂群」引导条', async () => {
    const { rerender } = render(
      <ModelSelector
        models={SWARM_MODELS}
        selectedId="claude-opus-5-5-native"
        onSelect={() => {}}
        swarmSupported={false}
        swarmMode={false}
        onSelectSwarmMode={() => {}}
      />,
    )
    const trigger = screen.getByRole('button', { name: '选择对话模型' })
    openMenu(trigger)
    await screen.findByTestId('model-picker-single-col')
    expect(screen.queryByTestId('model-picker-swarm-hint')).toBeNull()

    rerender(
      <ModelSelector
        models={SWARM_MODELS}
        selectedId="claude-opus-5-5-native"
        onSelect={() => {}}
        effortSupported={['low', 'medium', 'high']}
        effortActive="high"
        onSelectEffort={() => {}}
        swarmSupported={false}
        swarmMode={false}
        onSelectSwarmMode={() => {}}
      />,
    )
    await screen.findByTestId('model-picker-two-col')
    expect(screen.queryByTestId('model-picker-swarm-hint')).toBeNull()
  })

  it('OCV5-872: placement="composer" 渲染输入坞融合胶囊且桌面弹层向上右对齐展开', async () => {
    const onCancelSwitch = vi.fn()
    render(
      <ModelSelector
        placement="composer"
        models={SWARM_MODELS}
        selectedId="antigravity-gemini-4-neon"
        onSelect={() => {}}
        swarmSupported
        swarmMode
        onSelectSwarmMode={() => {}}
        onCancelSwitch={onCancelSwitch}
      />,
    )
    const trigger = screen.getByRole('button', { name: '选择对话模型' })
    expect(trigger).toHaveAttribute('data-placement', 'composer')
    expect(trigger.className).toContain('h-8')
    expect(trigger.className).toContain('rounded-full')
    expect(trigger).toHaveAttribute('data-swarm-active', 'true')
    const cancelBtn = screen.getByTestId('model-switch-cancel')
    expect(cancelBtn.className).toContain('h-8')
    expect(cancelBtn).toHaveClass('oc-model-switch-cancel', 'oc-mobile-target', '[@media(hover:none)]:min-w-11')
    fireEvent.click(cancelBtn)
    expect(onCancelSwitch).toHaveBeenCalledTimes(1)

    openMenu(trigger)
    const twoCol = await screen.findByTestId('model-picker-two-col')
    expect(twoCol).toHaveAttribute('data-side', 'top')
    expect(twoCol).toHaveAttribute('data-align', 'end')
  })

  it('OCV5-1078: 移动端全量参数（速度+上下文+顾问模式+思考档位）使用视口上限参数坞且思考档位优先置顶，不挤压模型列表', async () => {
    const restore = stubViewport({ width: 390, height: 661 })
    try {
      const fullModels: PublicModel[] = [
        { id: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', cost_x: 0.5 },
        { id: 'gpt-6.2-sol-1m', display_name: 'GPT-6.2 Sol', cost_x: 0.8 },
        { id: 'gpt-6.2-astra', display_name: 'GPT-6.2 Astra', cost_x: 4.1 },
        { id: 'deepseek-v4', display_name: 'DeepSeek-V4', cost_x: 0.3 },
      ]
      render(
        <ModelSelector
          models={fullModels}
          selectedId="gpt-6.2-sol"
          onSelect={() => {}}
          serviceTier={null}
          onSelectServiceTier={() => {}}
          effortSupported={['low', 'medium', 'high']}
          effortActive="high"
          onSelectEffort={() => {}}
          collabMode="advisor"
          onSelectCollabMode={() => {}}
          advisorModels={[{ id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', engine: 'codex' }]}
          advisorModel="gpt-6.2-astra"
          onSelectAdvisorModel={() => {}}
          collabAsDefault={false}
          onCollabAsDefaultChange={() => {}}
        />,
      )
      fireEvent.click(screen.getByRole('button', { name: '选择对话模型' }))
      await screen.findByRole('dialog')

      const sheet = screen.getByTestId('model-picker-sheet')
      expect(sheet.className).toContain('overflow-hidden')

      const dock = screen.getByTestId('model-picker-extras-dock')
      expect(dock.className).toContain('model-picker-extras-dock')
      expect(dock.className).not.toContain('max-h-[44%]')

      const effortSlider = screen.getByTestId('model-picker-effort-slider')
      const collabSection = screen.getByTestId('model-picker-collab-section')
      expect(
        effortSlider.compareDocumentPosition(collabSection) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()
    } finally {
      restore()
    }
  })

  it('蜂群默认同家族，费用说明支持悬停和触摸，切换开关不切换模式', async () => {
    const select = vi.fn()
    function Picker({ mode }: { mode: 'solo' | 'swarm' }) {
      const [allowed, setAllowed] = useState(false)
      return (
        <SwarmFamilyContext.Provider value={{ allowed, setAllowed }}>
          <ModelSelector
            models={[{ id: 'antigravity-gemini-4-neon', display_name: 'Gemini 4 Neon', cost_x: 1 }]}
            selectedId="antigravity-gemini-4-neon" onSelect={() => {}}
            collabMode={mode} onSelectCollabMode={select} swarmSupported
            swarmMode={mode === 'swarm'} open onOpenChange={() => {}}
          />
        </SwarmFamilyContext.Provider>
      )
    }
    const view = render(<Picker mode="swarm" />)
    const toggle = await screen.findByRole('switch', { name: '多模型深度协作' })
    expect(toggle).not.toBeChecked()
    expect(toggle).toHaveAccessibleDescription('仅使用当前系列模型协同处理。新对话会记住上次选择。')
    const summary = screen.getByTestId('model-picker-swarm-tiering-hint')
    expect(summary).toHaveTextContent('多位助手并行分工，按各成员实际调用计费')
    expect(summary.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const info = screen.getByRole('button', { name: '多模型深度协作费用说明' })
    fireEvent.pointerOver(info, { pointerType: 'mouse' })
    expect(screen.getByRole('tooltip')).toHaveTextContent('启用多模型深度协作可能会产生更高费用')
    fireEvent.pointerOut(info, { pointerType: 'mouse' })
    expect(screen.queryByRole('tooltip')).toBeNull()
    fireEvent.click(info)
    expect(screen.getByRole('tooltip')).toBeVisible()
    fireEvent.keyDown(info, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(toggle).not.toBeChecked()
    fireEvent.click(info)
    fireEvent.blur(info)
    expect(screen.queryByRole('tooltip')).toBeNull()
    fireEvent.click(toggle)
    expect(toggle).toBeChecked()
    expect(toggle).toHaveAccessibleDescription('允许联合不同系列模型协同处理，费用可能更高。新对话会记住上次选择。')
    expect(select).not.toHaveBeenCalled()
    view.rerender(<Picker mode="solo" />)
    expect(screen.queryByRole('switch', { name: '多模型深度协作' })).toBeNull()
  })

  it('协作方式四项均有图标和文字，选中态不重复显示摘要，触发器保留模式图标', async () => {
    const { rerender } = render(
      <ModelSelector
        models={[
          { id: 'claude-sonnet-4-6-antigravity', display_name: 'Claude 4.6 (Antigravity)', cost_x: 1 },
          { id: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', cost_x: 2 },
        ]}
        selectedId="claude-sonnet-4-6-antigravity"
        onSelect={() => {}}
        collabMode="swarm"
        onSelectCollabMode={() => {}}
        advisorModels={[{ id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', engine: 'codex' }]}
        advisorModel="gpt-6.2-astra"
        swarmSupported
        swarmMode
        open
        onOpenChange={() => {}}
      />,
    )
    expect(
      screen.getByTestId('model-trigger-swarm-icon').querySelector('svg[data-solar-icon="swarm"]'),
    ).toHaveClass('oc-solar-icon', 'oc-solar-swarm')

    const collabSection = await screen.findByTestId('model-picker-collab-section')
    const modes = collabSection.querySelectorAll('button[data-collab-mode]')
    expect(Array.from(modes, button => button.textContent)).toEqual(['单人', '顾问', '圆桌', '蜂群'])
    for (const button of modes) {
      expect(button.querySelector('svg')).toBeInTheDocument()
      expect(button).toHaveAttribute('aria-pressed', String(button.textContent === '蜂群'))
    }
    expect(collabSection.textContent?.match(/蜂群/g)).toHaveLength(1)
    const activeSwarmSegIcon = collabSection.querySelector('[data-collab-mode="swarm"] svg[data-solar-icon="swarm"]')
    expect(activeSwarmSegIcon).toHaveClass('oc-solar-icon')
    expect(activeSwarmSegIcon).not.toHaveClass('oc-solar-swarm')

    rerender(
      <ModelSelector
        models={[{ id: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', cost_x: 2 }]}
        selectedId="gpt-6.2-sol"
        onSelect={() => {}}
        collabMode="team"
        onSelectCollabMode={() => {}}
      />,
    )
    expect(
      screen.getByTestId('model-trigger-collab-icon').querySelector('svg[data-solar-icon="team"]'),
    ).toHaveClass('oc-solar-icon', 'oc-solar-team')

    rerender(
      <ModelSelector
        models={[{ id: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', cost_x: 2 }]}
        selectedId="gpt-6.2-sol"
        onSelect={() => {}}
        collabMode="advisor"
        onSelectCollabMode={() => {}}
      />,
    )
    expect(
      screen.getByTestId('model-trigger-collab-icon').querySelector('svg[data-solar-icon="advisor"]'),
    ).toHaveClass('oc-solar-icon', 'oc-solar-advisor')
  })

  it('OCV5-1095: placement="composer" 触发器具备窄屏收缩与防溢出约束，并收口 <sm 冗余协作文字徽标同时保留图标与速度徽标', () => {
    const { rerender } = render(
      <ModelSelector
        placement="composer"
        models={[
          { id: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol (Antigravity)', engine: 'antigravity', cost_x: 1 },
        ]}
        selectedId="gpt-6.2-sol"
        onSelect={() => {}}
        serviceTier="ultrafast"
        onSelectServiceTier={() => {}}
        swarmSupported
        swarmMode
        onSelectSwarmMode={() => {}}
      />,
    )

    const trigger = screen.getByRole('button', { name: '选择对话模型' })
    expect(trigger).toHaveClass('min-w-0', 'max-w-full', 'overflow-hidden', 'px-2', 'sm:px-2.5')
    expect(screen.getByTestId('model-trigger-swarm-icon')).toBeInTheDocument()
    const swarmBadge = screen.getByTestId('model-trigger-swarm-badge')
    expect(swarmBadge).toHaveClass('inline-flex', 'px-1', 'sm:px-1.5')
    const speedBadge = screen.getByTestId('model-trigger-speed-mobile')
    expect(speedBadge).toHaveTextContent('Ultrafast 6×')
    expect(speedBadge).toHaveClass('px-1', 'sm:hidden', 'max-sm:col-span-2')

    rerender(
      <ModelSelector
        placement="composer"
        models={[
          { id: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', engine: 'codex', cost_x: 1 },
        ]}
        selectedId="gpt-6.2-sol"
        onSelect={() => {}}
        collabMode="team"
        onSelectCollabMode={() => {}}
      />,
    )
    expect(screen.getByTestId('model-trigger-collab-icon')).toBeInTheDocument()
    expect(screen.getByTestId('model-trigger-collab-badge')).toHaveClass('inline-flex', 'px-1', 'sm:px-1.5')

    rerender(
      <ModelSelector
        placement="composer"
        models={[
          { id: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', engine: 'codex', cost_x: 1 },
        ]}
        selectedId="gpt-6.2-sol"
        onSelect={() => {}}
        loading
        onCancelSwitch={() => {}}
      />,
    )
    expect(screen.getByTestId('model-trigger-loading')).toHaveClass('hidden', 'sm:inline')
  })

  it('OCV5-1135: 折叠屏展开态 747×680 空态居中（上下空间均 <380px）自动升格为宽屏居中双栏 BottomSheet 且不裁切', async () => {
    const restore = stubViewport({ width: 747, height: 680 })
    const origInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight')
    const origVisualViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport')
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 680 })
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: { height: 680, addEventListener: () => {}, removeEventListener: () => {} },
    })
    try {
      const onSelect = vi.fn()
      const onSelectEffort = vi.fn()
      render(
        <ModelSelector
          placement="composer"
          models={[
            { id: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', cost_x: 0.5 },
            { id: 'deepseek-v4', display_name: 'DeepSeek-V4', cost_x: 0.3 },
          ]}
          selectedId="gpt-6.2-sol"
          onSelect={onSelect}
          effortSupported={['low', 'medium', 'high']}
          effortActive="high"
          onSelectEffort={onSelectEffort}
        />,
      )
      const trigger = screen.getByRole('button', { name: '选择对话模型' })
      expect(trigger).toHaveClass('oc-mobile-target', '[@media(hover:none)]:min-h-11')
      expect(trigger.className).not.toContain('before:-inset-1')
      // 模拟折叠屏空态居中：rect.top=340 -> spaceAbove=284<380, spaceBelow=680-376-12=292<380
      vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
        x: 480,
        y: 340,
        top: 340,
        bottom: 376,
        left: 480,
        right: 620,
        width: 140,
        height: 36,
        toJSON: () => ({}),
      })

      openMenu(trigger)
      const dialog = await screen.findByRole('dialog')
      expect(dialog.className).toContain('model-picker-sheet')
      expect(dialog.className).toContain('model-picker-sheet-wide')
      expect(dialog.className).toContain('max-w-[min(680px,calc(100vw-24px))]')
      expect(dialog.className).toContain('mx-auto')
      expect(dialog.className).toContain('rounded-t-2xl')
      expect(dialog.className).not.toContain('model-picker-sheet-short')

      const twoColSheet = screen.getByTestId('model-picker-sheet-two-col')
      expect(twoColSheet).toBeInTheDocument()
      expect(screen.getByTestId('model-picker-list-col').className).toContain('flex-[55_1_0%]')
      expect(screen.getByTestId('model-picker-extras-col').className).toContain('flex-[45_1_0%]')

      // 左栏模型与右栏执行参数连续交互保持打开，点「完成」后关闭
      fireEvent.click(screen.getByTestId('model-picker-extras-col').querySelector('[data-effort="low"]')!)
      expect(onSelectEffort).toHaveBeenCalledWith('low')
      expect(screen.getByRole('dialog')).toBeInTheDocument()

      fireEvent.click(screen.getByRole('menuitem', { name: /DeepSeek-V4/ }))
      expect(onSelect).toHaveBeenCalledWith('deepseek-v4')
      expect(screen.getByRole('dialog')).toBeInTheDocument()

      fireEvent.click(screen.getByTestId('model-picker-done'))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    } finally {
      if (origInnerHeight) Object.defineProperty(window, 'innerHeight', origInnerHeight)
      if (origVisualViewport) Object.defineProperty(window, 'visualViewport', origVisualViewport)
      else Reflect.deleteProperty(window, 'visualViewport')
      restore()
    }
  })

  it('OCV5-1135: 矮顶足底空间（spaceAbove<380 && spaceBelow>spaceAbove+40）动态翻面 side="bottom"；活跃底部聊天态保持 side="top" 且 medium 居中对齐', async () => {
    const restore = stubViewport({ width: 747, height: 820 })
    const origInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight')
    const origVisualViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport')
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 820 })
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: { height: 820, addEventListener: () => {}, removeEventListener: () => {} },
    })
    try {
      const { unmount } = render(
        <ModelSelector
          placement="composer"
          models={[
            { id: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', cost_x: 0.5 },
            { id: 'deepseek-v4', display_name: 'DeepSeek-V4', cost_x: 0.3 },
          ]}
          selectedId="gpt-6.2-sol"
          onSelect={() => {}}
          effortSupported={['low', 'medium', 'high']}
          effortActive="high"
          onSelectEffort={() => {}}
        />,
      )
      const trigger = screen.getByRole('button', { name: '选择对话模型' })
      // 上方 260-56=204 < 380，下方 820-296-12=512 > 380 且 > 204+40 -> 翻面 bottom
      vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
        x: 480, y: 260, top: 260, bottom: 296, left: 480, right: 620, width: 140, height: 36, toJSON: () => ({}),
      })
      openMenu(trigger)
      const bottomPopover = await screen.findByTestId('model-picker-two-col')
      expect(bottomPopover).toHaveAttribute('data-side', 'bottom')
      expect(bottomPopover).toHaveAttribute('data-align', 'center')
      unmount()

      // 活跃聊天态（Composer 在底部）：上方 740-56=684 >= 380 -> 保持 side="top" + align="center"
      const { unmount: unmountBottom } = render(
        <ModelSelector
          placement="composer"
          models={[
            { id: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', cost_x: 0.5 },
            { id: 'deepseek-v4', display_name: 'DeepSeek-V4', cost_x: 0.3 },
          ]}
          selectedId="gpt-6.2-sol"
          onSelect={() => {}}
          effortSupported={['low', 'medium', 'high']}
          effortActive="high"
          onSelectEffort={() => {}}
          collabMode="solo"
          onSelectCollabMode={() => {}}
        />,
      )
      const triggerBottom = screen.getByRole('button', { name: '选择对话模型' })
      vi.spyOn(triggerBottom, 'getBoundingClientRect').mockReturnValue({
        x: 480, y: 740, top: 740, bottom: 776, left: 480, right: 620, width: 140, height: 36, toJSON: () => ({}),
      })
      openMenu(triggerBottom)
      const topPopover = await screen.findByTestId('model-picker-two-col')
      expect(topPopover).toHaveAttribute('data-side', 'top')
      expect(topPopover).toHaveAttribute('data-align', 'center')
      expect(screen.getByTestId('model-picker-search-input')).toHaveClass('text-base', 'md:text-sm')
      expect(screen.getByTestId('model-picker-collab-scenario')).toBeInTheDocument()
      unmountBottom()

      // 空态居中（top=420, bottom=456, vh=900）：上方 364 < 460 且下方 428 > 364 -> 自动朝下展开防撞顶
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 })
      Object.defineProperty(window, 'visualViewport', {
        configurable: true,
        value: { height: 900, width: 1440, addEventListener: () => {}, removeEventListener: () => {} },
      })
      render(
        <ModelSelector
          placement="composer"
          models={[
            { id: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', cost_x: 0.5 },
            { id: 'deepseek-v4', display_name: 'DeepSeek-V4', cost_x: 0.3 },
          ]}
          selectedId="gpt-6.2-sol"
          onSelect={() => {}}
          effortSupported={['low', 'medium', 'high']}
          effortActive="high"
          onSelectEffort={() => {}}
        />,
      )
      const centeredTrigger = screen.getByRole('button', { name: '选择对话模型' })
      vi.spyOn(centeredTrigger, 'getBoundingClientRect').mockReturnValue({
        x: 680, y: 420, top: 420, bottom: 456, left: 680, right: 820, width: 140, height: 36, toJSON: () => ({}),
      })
      openMenu(centeredTrigger)
      const centeredPopover = await screen.findByTestId('model-picker-two-col')
      expect(centeredPopover).toHaveAttribute('data-side', 'bottom')
    } finally {
      if (origInnerHeight) Object.defineProperty(window, 'innerHeight', origInnerHeight)
      if (origVisualViewport) Object.defineProperty(window, 'visualViewport', origVisualViewport)
      else Reflect.deleteProperty(window, 'visualViewport')
      restore()
    }
  })
})

describe('ModelSelector Pi 引擎支持', () => {
  const PI_MODELS: PublicModel[] = [
    {
      id: 'pi-gemini-4-neon',
      display_name: 'Gemini 4 Neon (Pi)',
      engine: 'pi',
      supported_efforts: ['low', 'medium', 'high', 'xhigh'],
      context_window: 500_000,
      supports_vision: true,
    },
    {
      id: 'pi-gemini-3.5-flash-lite',
      display_name: 'Gemini 3.5 Flash Lite (Pi)',
      engine: 'pi',
      supported_efforts: ['low', 'medium', 'high'],
      context_window: 500_000,
      supports_vision: true,
    },
  ]

  it('清洗 (Pi) 括号后缀，不重复渲染 Pi 徽章', () => {
    expect(parseModelDisplayMeta('Gemini 4 Neon (Pi)', 'pi-gemini-4-neon')).toEqual({
      raw: 'Gemini 4 Neon (Pi)',
      cleanName: 'Gemini 4 Neon',
      tags: [],
    })
    expect(parseModelDisplayMeta('Gemini 3.5 Flash Lite (Pi)', 'pi-gemini-3.5-flash-lite')).toEqual({
      raw: 'Gemini 3.5 Flash Lite (Pi)',
      cleanName: 'Gemini 3.5 Flash Lite',
      tags: [],
    })
  })

  it('能力只取当前目录；同 ID 动态降级不再展示可用提示，不私自切换', async () => {
    const onSelect = vi.fn()
    const view = (models: PublicModel[]) =>
      <ModelSelector models={models} selectedId="pi-gemini-4-neon" onSelect={onSelect} />
    const { rerender } = render(view(PI_MODELS))
    openMenu(screen.getByRole('button', { name: '选择对话模型' }))
    expect((await screen.findByTestId('model-capabilities')).textContent).toContain('支持看图 · 上下文 500K tokens')
    for (const [tokens, label] of [[400_000, '400K'], [1_000_000, '1M'], [1_048_576, '1M']] as const) {
      rerender(view(PI_MODELS.map((m) => ({ ...m, context_window: tokens }))))
      expect(screen.getByTestId('model-capabilities')).toHaveTextContent(`上下文 ${label} tokens`)
    }
    rerender(view(PI_MODELS.map((m) => ({ ...m, supports_vision: false }))))
    expect((await screen.findByTestId('model-capabilities')).textContent).toContain('不支持看图')
    rerender(view(PI_MODELS.map((m) => ({ ...m, degraded: true }))))
    expect((await screen.findByRole('note')).textContent).toContain('暂不可用')
    expect(screen.queryByTestId('model-capabilities')).toBeNull()
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('渲染并可选择 pi 引擎模型', async () => {
    const onSelect = vi.fn()
    render(<ModelSelector models={PI_MODELS} selectedId="pi-gemini-4-neon" onSelect={onSelect} />)
    const trigger = screen.getByRole('button', { name: '选择对话模型' })
    expect(trigger.textContent).toContain('Gemini 4 Neon')
    openMenu(trigger)
    const items = await screen.findAllByRole('menuitem')
    const target = items.find((i) => i.getAttribute('data-model-id') === 'pi-gemini-3.5-flash-lite')
    expect(target).toBeTruthy()
    expect(target?.textContent).toContain('Gemini 3.5 Flash Lite')
    if (target) fireEvent.click(target)
    expect(onSelect).toHaveBeenCalledWith('pi-gemini-3.5-flash-lite')
  })
})

describe('ModelSelector 执行环境联动（本机桌面仅远程服务池模型 vs 云端全部模型）', () => {
  const MIXED_MODELS: PublicModel[] = [
    { id: 'deepseek-v4-flash', display_name: 'DeepSeek V4 Flash', engine: 'ccb', placement: 'local' },
    { id: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', engine: 'codex', placement: 'local' },
    {
      id: 'gpt-6.2-sol-remote',
      display_name: 'GPT-6.2 Sol 远程池',
      engine: 'codex',
      placement: 'remote_pool',
    },
    {
      id: 'antigravity-gemini-4-neon-remote',
      display_name: 'Gemini 4 Neon 远程池',
      engine: 'antigravity',
      placement: 'remote_pool',
    },
  ]

  const MIXED_LOCKED: LockedPublicModel[] = [
    { id: 'gpt-6.3-astra', display_name: 'GPT-6.3 Astra', min_plan_code: 'pro' },
    { id: 'gpt-6-luna-remote', display_name: 'GPT-6 Luna 远程池', min_plan_code: 'pro' },
  ]

  it('desktop 环境严格仅展示远程服务池模型与远程锁定行，并支持顶部一键「在云端继续」', async () => {
    const onSwitchEnv = vi.fn()
    const { rerender } = render(
      <ModelSelector
        models={MIXED_MODELS}
        lockedModels={MIXED_LOCKED}
        selectedId="gpt-6.2-sol-remote"
        onSelect={() => {}}
        executionEnv="desktop"
        onSwitchExecutionEnv={onSwitchEnv}
      />,
    )

    const trigger = screen.getByRole('button', { name: '选择对话模型' })
    openMenu(trigger)

    const banner = await screen.findByTestId('model-picker-desktop-env-banner')
    expect(banner).toHaveTextContent('部分模型仅在云端可用')

    expect(document.querySelector('[data-model-id="gpt-6.2-sol-remote"]')).toBeInTheDocument()
    expect(document.querySelector('[data-model-id="antigravity-gemini-4-neon-remote"]')).toBeInTheDocument()
    expect(document.querySelector('[data-model-id="gpt-6-luna-remote"]')).toBeInTheDocument()
    expect(document.querySelector('[data-model-id="deepseek-v4-flash"]')).toBeNull()
    expect(document.querySelector('[data-model-id="gpt-6.2-sol"]')).toBeNull()
    expect(document.querySelector('[data-model-id="gpt-6.3-astra"]')).toBeNull()

    fireEvent.click(screen.getByTestId('model-picker-switch-to-cloud-btn'))
    expect(onSwitchEnv).toHaveBeenCalledWith('cloud')

    // 切回云端容器后全部模型与本地锁定行均恢复可见，顶部本机提示条消失
    rerender(
      <ModelSelector
        models={MIXED_MODELS}
        lockedModels={MIXED_LOCKED}
        selectedId="gpt-6.2-sol-remote"
        onSelect={() => {}}
        executionEnv="cloud"
        onSwitchExecutionEnv={onSwitchEnv}
      />,
    )
    expect(screen.queryByTestId('model-picker-desktop-env-banner')).toBeNull()
    expect(document.querySelector('[data-model-id="deepseek-v4-flash"]')).toBeInTheDocument()
    expect(document.querySelector('[data-model-id="gpt-6.2-sol"]')).toBeInTheDocument()
    expect(document.querySelector('[data-model-id="gpt-6.3-astra"]')).toBeInTheDocument()
  })

  it('desktop 环境无任何远程服务池模型时仍可打开并展示空态与「在云端继续」按钮', async () => {
    const onSwitchEnv = vi.fn()
    const localOnly: PublicModel[] = [
      { id: 'deepseek-v4-flash', display_name: 'DeepSeek V4 Flash', placement: 'local' },
    ]
    render(
      <ModelSelector
        models={localOnly}
        selectedId="deepseek-v4-flash"
        onSelect={() => {}}
        executionEnv="desktop"
        onSwitchExecutionEnv={onSwitchEnv}
      />,
    )

    const trigger = screen.getByRole('button', { name: '选择对话模型' })
    expect(trigger).not.toBeDisabled()
    openMenu(trigger)

    const empty = await screen.findByTestId('model-picker-desktop-empty')
    expect(empty).toHaveTextContent('本机暂无可用模型')
    fireEvent.click(screen.getByTestId('model-picker-empty-switch-cloud-btn'))
    expect(onSwitchEnv).toHaveBeenCalledWith('cloud')
  })
})
