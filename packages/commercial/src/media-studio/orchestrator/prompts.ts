// OCV5-591 A2-1a — provider prompts are assembled by code (no LLM call): the shot spec plus
// its selected locked descriptors. Legacy shots without a cast list retain the whole bible.

export interface BibleEntry {
  kind: 'character' | 'scene' | 'style'
  name: string
  descriptor: string
}

export interface ShotSpecForPrompt {
  title?: string
  framing?: string
  action?: string
  anchors?: string[]
  exclude?: string[]
  axis?: string
  direction?: string
  relayFrom?: { axis?: string; direction?: string; exit?: string }
  entry?: string
  exit?: string
  link?: string
  avoid?: string[]
  noText?: boolean
  selection?: string
}

export function shotBible<T extends Pick<BibleEntry, 'name' | 'kind'>>(shot: ShotSpecForPrompt, bible: T[]): T[] {
  const active = Array.isArray(shot.anchors) ? new Set(shot.anchors) : null
  const excluded = new Set(Array.isArray(shot.exclude) ? shot.exclude : [])
  const order = { character: 0, scene: 1, style: 2 }
  return bible.filter(a => !excluded.has(a.name) && (!active || active.has(a.name)))
    .sort((a, b) => order[a.kind] - order[b.kind] ||
      (active ? shot.anchors!.indexOf(a.name) - shot.anchors!.indexOf(b.name) : 0))
}

/** The same blocking and end-pose instructions travel with the take into QA. */
export function staging(shot: ShotSpecForPrompt, motion: boolean): string {
  const from = shot.link === 'relay' ? shot.relayFrom : undefined
  const change = from && [
    from.exit && `收势：${from.exit}`,
    from.axis && `轴线与光源：${from.axis}`,
    from.direction && `运动方向：${from.direction}`,
  ].filter(Boolean).join('，')
  return [
    change && `承接前镜（${change}），过渡到本镜指定状态`,
    shot.axis && `轴线与光源：${shot.axis}`,
    shot.direction && `运动方向：${shot.direction}`,
    shot.entry && `起始：${shot.entry}`,
    motion && shot.exit && `收势：${shot.exit}`,
    shot.link === 'relay' && !change && '承接前镜动作方向与姿态',
    shot.exclude?.length && `不可入画：${shot.exclude.join('、')}`,
    shot.avoid?.length && `避免：${shot.avoid.join('、')}`,
    shot.noText ? '画面不要文字' : shot.selection && '不绘制标题或字幕，交给后期',
  ].filter(Boolean).join('；')
}

const ASPECT_WORDS: Record<string, string> = {
  '16:9': '横屏 16:9 构图',
  '9:16': '竖屏 9:16 构图',
  '1:1': '方形 1:1 构图',
}

const MAX_PROMPT = 4000

function clip(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s
}

export function bibleBlock(bible: BibleEntry[]): string {
  const order = { character: 0, scene: 1, style: 2 }
  return [...bible]
    .sort((a, b) => order[a.kind] - order[b.kind])
    .map(
      (b) =>
        `【${b.kind === 'character' ? '角色' : b.kind === 'scene' ? '场景' : '风格'}·${clip(b.name, 40)}】${clip(b.descriptor, 600)}`,
    )
    .join('\n')
}

/** Reference image for one bible entry (character sheet / establishing shot). */
export function biblePrompt(entry: BibleEntry, aspect: string): string {
  const what =
    entry.kind === 'character'
      ? '角色设定图：全身、正侧面清晰、背景简洁，便于后续镜头保持外观一致'
      : entry.kind === 'scene'
        ? '场景定调图：交代环境、光线和色调，不出现人物'
        : '风格参考图：体现整体色调、质感和光线'
  return clip(`${what}。${ASPECT_WORDS[aspect] ?? ''}。\n${bibleBlock([entry])}`, MAX_PROMPT)
}

/** First frame of a shot: the shot's own spec, then the locked bible verbatim. */
export function framePrompt(shot: ShotSpecForPrompt, bible: BibleEntry[], aspect: string): string {
  const head = [
    shot.framing && `景别：${clip(shot.framing, 12)}`,
    shot.action && `画面：${clip(shot.action, 120)}`,
    staging(shot, false),
  ]
    .filter(Boolean)
    .join('；')
  return clip(
    `${head}。${ASPECT_WORDS[aspect] ?? ''}，电影感，真实光影。\n${bibleBlock(shotBible(shot, bible))}`,
    MAX_PROMPT,
  )
}

/** A redo after visual QA (A2-1b-1): what the judge said to avoid, appended to the prompt. */
export function withAvoid(prompt: string, avoid: string[] | undefined, max = MAX_PROMPT): string {
  if (!avoid?.length) return prompt
  const tail = `\n避免：${avoid.map((a) => clip(a, 120)).join('；')}`
  return clip(prompt, Math.max(0, max - tail.length)) + tail
}

/** Image-to-video motion prompt (the first frame already carries the look). */
export function videoPrompt(shot: ShotSpecForPrompt): string {
  return clip(
    [
      shot.action && `动作：${clip(shot.action, 120)}`,
      shot.framing && `镜头：${clip(shot.framing, 12)}`,
      staging(shot, true),
      '运动自然连贯，保持角色外观不变',
    ]
      .filter(Boolean)
      .join('；'),
    1000,
  )
}
