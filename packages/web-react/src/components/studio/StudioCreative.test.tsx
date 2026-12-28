import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { type ComponentProps, useLayoutEffect } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { createMemoryAuthSession } from '../../lib/authSession'
import { StudioCreative } from './StudioCreative'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function fixture(): ComponentProps<typeof StudioCreative> {
  return {
    auth: createMemoryAuthSession(vi.fn(), 'test'),
    cap: { engine: true, edge: true, upscale: true, sfx: true },
    view: {
      project: {
        id: 'qa',
        title: '雨天',
        brief: '',
        status: 'running',
        autonomy: 'confirm',
        aspect: '16:9',
        fps: 24,
        targetSec: 30,
        budgetCredits: '500',
        spentCredits: '0',
        reservedCredits: '0',
        settings: {},
        rev: 1,
        createdAt: '',
        updatedAt: '',
      },
      shots: [],
      lines: [],
      events: [],
      assets: [],
      takes: [],
    },
    selected: [],
    onRefresh: vi.fn(),
    onLocate: vi.fn(),
  }
}

const button = (name: string | RegExp) => screen.getByRole('button', { name })
const open = (name: string | RegExp) => fireEvent.click(button(name))
const prompt = () =>
  screen.getByRole('textbox', { name: /对白脚本|曲风、乐器与情绪|朗读文本|音效描述/ })
const change = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } })
const lines = 'A: 是雨吗？\nB: 是的。'

test('Sound is opt-in per tool, sends no shared quota flag, lyrics or other engine voices', async () => {
  const bodies: Array<{ job: unknown; sharedAudio?: boolean }> = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)))
    return Response.json({ error: { code: 'STUDIO_TOOL_OFF' } }, { status: 503 })
  })
  const props = fixture()
  render(<StudioCreative {...props} cap={{ ...props.cap, sharedAudio: true, sound: { voice: true }, sfx: false }} />)
  const optIn = () => fireEvent.click(screen.getByLabelText('使用 OpenAI Sound'))
  optIn()
  change(prompt(), '欢迎。')
  change(screen.getByLabelText('音色'), 'female')
  open(/确认生成/)
  await screen.findByRole('alert')
  expect(bodies[0]?.job).toEqual({ kind: 'voice', prompt: '欢迎。', channel: 'sound', voice: 'female' })
  open('原创音乐')
  expect(screen.getByLabelText('使用 OpenAI Sound')).not.toBeChecked()
  change(screen.getByLabelText('形式'), 'song')
  change(screen.getByLabelText('歌词（可选）'), '保留但不发送')
  optIn()
  expect(screen.queryByLabelText('歌词（可选）')).toBeNull()
  change(prompt(), '温暖的器乐')
  change(screen.getByLabelText(/原创纯音乐/), '24')
  open(/确认生成/)
  await screen.findByRole('alert')
  expect(bodies[1]?.job).toEqual({ kind: 'music', channel: 'sound', instrumental: true, prompt: '温暖的器乐', seconds: 24 })
  open('AI 音效')
  optIn()
  change(prompt(), '脚步')
  open(/确认生成/)
  await screen.findByRole('alert')
  expect(bodies[2]?.job).toEqual({ kind: 'sfx', channel: 'sound', prompt: '脚步', seconds: 5 })
  open('环境音')
  optIn()
  open(/确认生成/)
  await screen.findByRole('alert')
  expect(bodies[3]?.job).toEqual({ kind: 'ambient', sound: 'rain', channel: 'sound', seconds: 5 })
  expect(bodies.every(b => !b.sharedAudio)).toBe(true)
})

test('QA-01: dialogue and music survive round trips; each confirmed request only sends its own draft', async () => {
  const bodies: Array<{ job: unknown; requestId: string; confirmed: boolean }> = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)))
    return Response.json({ error: { code: 'STUDIO_TOOL_OFF' } }, { status: 503 })
  })
  render(<StudioCreative {...fixture()} />)
  open('双人对白')
  change(prompt(), lines)
  open('原创音乐')
  expect(prompt()).toHaveValue('')
  expect(button(/确认生成/)).toBeDisabled()
  change(prompt(), '  弦乐，舒缓  ')
  open(/确认生成/)
  await screen.findByRole('alert')
  expect(bodies[0]).toMatchObject({
    confirmed: true,
    job: { kind: 'music', prompt: '弦乐，舒缓', instrumental: true },
  })
  open('双人对白')
  expect(prompt()).toHaveValue(lines)
  open('原创音乐')
  expect(prompt()).toHaveValue('  弦乐，舒缓  ')
  open(/确认生成/)
  await waitFor(() => expect(bodies).toHaveLength(2))
  expect(bodies[1]).toEqual(bodies[0])
  await screen.findByRole('alert')
  open('双人对白')
  open(/确认生成/)
  await screen.findByRole('alert')
  expect(bodies[2]).toMatchObject({ confirmed: true, job: { kind: 'dialogue', prompt: lines } })
})

test('provider failure blocks new media before submission without evicting pasted narration', () => {
  const props = fixture()
  const submit = vi.fn()
  vi.stubGlobal('fetch', submit)
  const project = props.view.project
  const paused = {
    ...props.view,
    project: { ...project, status: 'awaiting_user' as const, settings: { awaitingReason: 'provider_failure' } },
  }
  const seed = { seq: 1, kind: 'voice' as const, prompt: '' }
  const { rerender } = render(<StudioCreative {...props} view={paused} seed={seed} />)
  expect(screen.getByText(/制作已暂停/)).toBeVisible()
  change(prompt(), '云层散开，月亮升起来。')
  expect(button(/确认生成/)).toBeDisabled()
  open(/确认生成/)
  expect(submit).not.toHaveBeenCalled()
  rerender(<StudioCreative {...props} seed={seed} />)
  expect(prompt()).toHaveValue('云层散开，月亮升起来。')
  expect(button(/确认生成/)).toBeEnabled()
  expect(screen.queryByText(/制作已暂停/)).toBeNull()
})

test('each text, speech and sound tool retains its own inputs', () => {
  render(<StudioCreative {...fixture()} />)
  change(prompt(), '独白')
  change(screen.getByLabelText(/语气/), '低声')
  change(screen.getByLabelText('音色'), 'Puck')
  open('双人对白')
  expect(prompt()).toHaveValue('')
  expect(screen.getByLabelText(/语气/)).toHaveValue('')
  expect(screen.getByLabelText('角色 A')).toHaveValue('Kore')
  change(prompt(), lines)
  open('Edge 朗读')
  expect(prompt()).toHaveValue('')
  change(prompt(), '预告片')
  open('AI 音效')
  expect(prompt()).toHaveValue('')
  change(prompt(), '风铃')
  change(screen.getByRole('slider'), '9')
  open('环境音')
  expect(screen.getByRole('slider')).toHaveValue('5')
  open('AI 音效')
  expect(screen.getByRole('slider')).toHaveValue('9')
  expect(prompt()).toHaveValue('风铃')
  open('Edge 朗读')
  expect(prompt()).toHaveValue('预告片')
  open('单人配音')
  expect(prompt()).toHaveValue('独白')
  expect(screen.getByLabelText(/语气/)).toHaveValue('低声')
  expect(screen.getByLabelText('音色')).toHaveValue('Puck')
})

test('a mounted tool commits the director draft and shot together before passive effects', () => {
  const props = fixture()
  const commits: string[][] = []
  const view = {
    ...props.view,
    shots: [
      { id: 'shot-a', ordinal: 0, spec: { title: '晨雾' }, status: 'planned' as const, activeTakeId: null },
    ],
  }
  function Probe({ opened }: { opened: boolean }) {
    useLayoutEffect(() => {
      if (!opened) return
      const text = screen.getByLabelText<HTMLTextAreaElement>('朗读文本')
      const shot = screen.getByLabelText<HTMLSelectElement>('关联镜头')
      commits.push([text.value, shot.value])
    }, [opened])
    return (
      <StudioCreative
        {...props}
        view={view}
        selected={opened ? ['shot-a'] : []}
        seed={opened ? { seq: 1, prompt: '  清晨，林子里下起小雨。  ' } : undefined}
      />
    )
  }
  const { rerender } = render(<Probe opened={false} />)
  rerender(<Probe opened />)
  expect(commits).toEqual([['清晨，林子里下起小雨。', 'shot-a']])
})

test('a director seed fills the active blank draft once, never overwrites edits or replays on tool switch', () => {
  const props = fixture()
  const { rerender } = render(<StudioCreative {...props} seed={{ seq: 1, prompt: '晨雾' }} />)
  expect(prompt()).toHaveValue('晨雾')
  change(prompt(), '我的独白')
  open('原创音乐')
  expect(prompt()).toHaveValue('')
  rerender(<StudioCreative {...props} seed={{ seq: 1, prompt: '晨雾' }} />)
  expect(prompt()).toHaveValue('')
  rerender(<StudioCreative {...props} seed={{ seq: 2, prompt: '钢琴' }} />)
  expect(prompt()).toHaveValue('钢琴')
  change(prompt(), '弦乐')
  rerender(<StudioCreative {...props} seed={{ seq: 3, prompt: '' }} />)
  expect(prompt()).toHaveValue('弦乐')
  rerender(<StudioCreative {...props} seed={{ seq: 4, prompt: '轻柔' }} />)
  expect(prompt()).toHaveValue('弦乐')
  open('引用导演指令')
  expect(prompt()).toHaveValue('弦乐\n轻柔')
  rerender(<StudioCreative {...props} seed={{ seq: 5, prompt: '', history: true }} />)
  open(/新建创作/)
  expect(prompt()).toHaveValue('弦乐\n轻柔')
  open('单人配音')
  expect(prompt()).toHaveValue('我的独白')
})

test('shared Google audio exposes only music and TTS, sends explicit queue consent and stops on pause', async () => {
  const props = fixture()
  const cap = { ...props.cap, engine: false, audioOnly: true, sharedAudio: true, audioReady: true }
  const calls: unknown[] = []
  vi.stubGlobal('fetch', async (_: string, init: RequestInit) => {
    calls.push(JSON.parse(String(init.body)))
    return Response.json({ error: { code: 'STUDIO_AUDIO_QUOTA' } }, { status: 429 })
  })
  const { rerender } = render(<StudioCreative {...props} cap={cap} />)
  expect(screen.getByText('音乐与配音')).toBeInTheDocument()
  expect(screen.queryByText(/个人 API|Edge 朗读|字幕|环境音|AI 音效|超分/)).toBeNull()
  expect(button('双人对白')).toBeInTheDocument()
  open('原创音乐')
  change(prompt(), '轻快木吉他')
  open(/确认生成/)
  expect(await screen.findByRole('alert')).toHaveTextContent('24 小时')
  expect(calls).toMatchObject([
    { confirmed: true, sharedAudio: true, job: { kind: 'music', prompt: '轻快木吉他' } },
  ])
  rerender(<StudioCreative {...props} cap={{ ...cap, audioReady: false }} />)
  expect(button(/确认生成/)).toBeDisabled()
  expect(screen.getByText(/共享音频池暂不可用/)).toBeInTheDocument()
})

test('subscription music is explicit in the request; losing access never flips the draft to paid API', async () => {
  const props = fixture()
  const cap = {
    ...props.cap,
    sharedAudio: true,
    audioOnly: true,
    subscriptionMusic: true,
    sharedEdge: true,
    audioReady: true,
  }
  const calls: unknown[] = []
  vi.stubGlobal('fetch', async (_: string, init: RequestInit) => {
    calls.push(JSON.parse(String(init.body)))
    return Response.json({ error: { code: 'STUDIO_TOOL_OFF' } }, { status: 503 })
  })
  const { rerender } = render(<StudioCreative {...props} cap={cap} />)
  expect(button('Edge 朗读')).toHaveAttribute('aria-pressed', 'true')
  open('原创音乐')
  change(prompt(), '小提琴')
  open(/确认生成/)
  await screen.findByRole('alert')
  expect(calls).toMatchObject([
    { confirmed: true, sharedAudio: true, job: { channel: 'flow-music' } },
  ])
  rerender(<StudioCreative {...props} cap={{ ...cap, subscriptionMusic: false }} />)
  expect(button(/确认生成/)).toBeDisabled()
  expect(screen.getByText(/不会自动改用 API/)).toBeInTheDocument()
  change(screen.getByRole('combobox', { name: /音乐来源/ }), 'api')
  open(/确认生成/)
  await waitFor(() => expect(calls).toHaveLength(2))
  expect(calls[1]).toMatchObject({ confirmed: true, sharedAudio: true, job: { channel: 'api' } })
})

test('narration keeps pasted text and provider on pause and sends only the confirmed voice', async () => {
  const props = fixture()
  const cap = {
    ...props.cap,
    sharedAudio: true,
    sharedEdge: true,
    audioReady: true,
    openaiReady: true,
    apiMusicReady: false,
  }
  const calls: unknown[] = []
  vi.stubGlobal('fetch', async (_: string, init: RequestInit) => {
    calls.push(JSON.parse(String(init.body)))
    return Response.json({ error: { code: 'STUDIO_TOOL_OFF' } }, { status: 503 })
  })
  const seed = { seq: 1, kind: 'voice' as const, prompt: '' }
  const { rerender } = render(<StudioCreative {...props} cap={cap} seed={seed} />)
  change(prompt(), '你'.repeat(3201))
  expect(button(/确认生成/)).toBeDisabled()
  expect(prompt()).toHaveValue('你'.repeat(3201))
  const text = '从一滴雨开始。'.repeat(370)
  change(prompt(), text)
  change(screen.getByLabelText('配音服务'), 'openai')
  expect(prompt()).toHaveValue(text)
  expect(screen.getByLabelText('音色')).toHaveValue('coral')
  open(/确认生成/)
  await screen.findByRole('alert')
  expect(calls).toMatchObject([
    {
      confirmed: true,
      sharedAudio: true,
      job: { kind: 'voice', channel: 'openai', voice: 'coral', prompt: text },
    },
  ])
  rerender(<StudioCreative {...props} cap={{ ...cap, openaiReady: false }} seed={seed} />)
  expect(button(/确认生成/)).toBeDisabled()
  expect(screen.getByLabelText('配音服务')).toHaveValue('openai')
  expect(calls).toHaveLength(1)
})

test('OCV5-1711: exposes all 30 Gemini and 13 OpenAI voices, supports style keyword search, and defaults to OpenAI when only openaiReady is true', async () => {
  const props = fixture()
  const bodies: Array<{ job: unknown; sharedAudio?: boolean }> = []
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (String(url).includes('/voices')) {
      return Response.json({
        voices: [
          {
            id: 'fable',
            name: 'Fable · 英伦戏剧表现力声线',
            channel: 'openai',
            source: 'builtin',
            description: ['英式叙事声线'],
            ready: true,
          },
        ],
        total: 1,
        mode: 'semantic',
        channels: {
          minimax: { ready: false, count: 11 },
          gemini: { ready: false, count: 30 },
          openai: { ready: true, count: 13 },
          edge: { ready: false, count: 3 },
        },
      })
    }
    bodies.push(JSON.parse(String(init?.body)))
    return Response.json({ error: { code: 'STUDIO_TOOL_OFF' } }, { status: 503 })
  })

  const bothReady = {
    ...props.cap,
    engine: false,
    sharedAudio: true,
    audioReady: true,
    openaiReady: true,
  }
  const { unmount } = render(<StudioCreative {...props} cap={bothReady} />)
  const geminiSelect = screen.getByLabelText<HTMLSelectElement>('音色')
  expect(geminiSelect.options).toHaveLength(30)
  expect(Array.from(geminiSelect.options).map((o) => o.value)).toEqual(
    expect.arrayContaining(['Kore', 'Charon', 'Sulafat', 'Vindemiatrix', 'Sadaltager']),
  )

  change(screen.getByLabelText('配音服务'), 'openai')
  const openaiSelect = screen.getByLabelText<HTMLSelectElement>('音色')
  expect(openaiSelect.options).toHaveLength(13)
  expect(Array.from(openaiSelect.options).map((o) => o.value)).toEqual(
    expect.arrayContaining(['coral', 'marin', 'cedar', 'fable', 'verse', 'shimmer', 'ash', 'ballad', 'echo']),
  )
  unmount()

  // When only OpenAI TTS key is ready (audioReady: false, openaiReady: true), defaults straight to OpenAI TTS
  render(
    <StudioCreative
      {...props}
      cap={{ ...props.cap, engine: false, sharedAudio: true, audioReady: false, openaiReady: true }}
    />,
  )
  expect(screen.getByLabelText('配音服务')).toHaveValue('openai')
  change(screen.getByLabelText('搜索音色（可选）'), '英式')
  fireEvent.click(screen.getByRole('button', { name: /Fable/ }))
  expect(screen.getByLabelText('音色')).toHaveValue('fable')
  change(prompt(), 'Good evening, London.')
  open(/确认生成/)
  await screen.findByRole('alert')
  expect(bodies[0]).toMatchObject({
    sharedAudio: true,
    job: { kind: 'voice', channel: 'openai', voice: 'fable', prompt: 'Good evening, London.' },
  })
})
