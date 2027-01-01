// A project-owned, versioned hand-off. Plans are creative intent, never permission
// to generate, substitute a voice or overwrite an adopted take / manual timeline.
import type { StudioPlan } from './plan.js'

export const DIRECTING = {
  documentary: {
    structure: ['感官悬念', '空间定位', '观察线索', '完整动作', '留白与反应', '证据收束'],
    rhythm: '先动作后解说；建立方位再跟拍，完整保留动作因果，允许静镜和留白',
    sound: '现场声优先，旁白给观察让路，不虚构同期声',
    selection: '身份、光源与运动方向连续；不推断未拍到的结果',
  },
  product: {
    structure: ['使用问题', '真实操作', '效果与品牌收束'],
    rhythm: '先交代用途，再用完整手部动作证明效果，结尾留出辨识时间',
    sound: '操作声对应动作，短旁白不盖住关键反馈',
    selection: '产品轮廓、标识、文字和操作步骤准确，不夸大功能',
  },
  explainer: {
    structure: ['提出问题', '分解机制', '展示证据', '回扣答案'],
    rhythm: '先量旁白，一镜一知识点；复杂概念留足阅读时间',
    sound: '术语清晰、停顿自然，配乐避让人声',
    selection: '关键名词、数值及因果与画面逐句对应，区分事实与示意',
  },
  general: {
    structure: ['引入', '发展', '转折', '收束'],
    rhythm: '按动作落点安排景别和停顿，不均分时长',
    sound: '让环境声、对白与音乐各有空间',
    selection: '主体、轴线、动作和情绪连续，服从用户指定风格',
  },
} as const

export function directorBrief(brief: string, targetSec: number) {
  const genre = /科普|教学|知识讲解|原理讲解|explainer/i.test(brief)
    ? 'explainer'
    : /产品|广告|商品|带货|product demo/i.test(brief)
      ? 'product'
      : /纪录|纪实|documentary/i.test(brief)
        ? 'documentary'
        : 'general'
  const strictDuration =
    /严格|精确|必须满|exactly|固定片长/i.test(brief) ||
    (new RegExp(`(?:^|[^0-9])${targetSec}\\s*(?:秒|s\\b)`, 'i').test(brief) &&
      !/(?:约|大概|大约|大致|around|about)\s*\d+|\d+\s*(?:秒|s)\s*(?:左右|上下)/i.test(brief))
  const soundBrief = brief.replace(/(?:不要|无需|取消|不用|禁止|不必|不)(?:全程|全片)?静音/g, '')
  const silent = /(?:全片|全程|纯|完全)?静音|无声片|全程无声|silent film/i.test(soundBrief)
  const ambientOnly = /(?:仅|只要|只留|仅保留|只保留)(?:原片)?(?:环境声|现场声)/.test(soundBrief)
  const noVoice =
    silent ||
    ambientOnly ||
    /(?:不需要|不要|不用|无|禁用|去掉|关闭|不加|不配)(?:任何|自动)?(?:旁白|口播|配音|人声)|纯画面|no (?:voice[- ]?over|narration)/i.test(
      brief,
    )
  const noMusic =
    silent ||
    ambientOnly ||
    /(?:无|禁用|不要|不加|去掉|不用|不需要|关闭|禁止|不配)(?:任何|背景|自动|加|使用)*(?:配乐|音乐|BGM)|仅旁白|纯旁白|(?:no|without) (?:background )?music/i.test(
      brief,
    )
  const noText = /(?:无|禁止|不加|不要|不需要|不显示)(?:任何)?(?:文字|屏幕文字)|no text/i.test(
    brief,
  )
  const noSubs =
    noText ||
    /(?:无|禁用|禁止|去掉|不加|不要|不需要|不显示|关闭)(?:任何|烧录)?字幕|no (?:subtitles?|captions?)/i.test(
      brief,
    )
  const end =
    /(?:片尾|结尾|最后|收尾|末尾)(?:\s*(\d{1,3}(?:\.\d+)?)\s*秒)?[^，。；\n]{0,12}(?:片名|标题)|(?:片名|标题)[^，。；\n]{0,10}(?:片尾|结尾|最后|收尾|末尾)(?:\s*(\d{1,3}(?:\.\d+)?)\s*秒)?/.exec(
      brief,
    )
  const hideTitle =
    noText ||
    /(?:不要|禁止|去掉|无|不加|不需要|不显示)(?:任何)?(?:标题|片名)|no titles?/i.test(brief)
  const titlePlacement = hideTitle
    ? 'none'
    : end
      ? 'end'
      : /(?:不要|无|去掉|不加|不需要)片头/.test(brief) || noSubs
        ? 'none'
        : 'start'
  return {
    genre,
    strategy: DIRECTING[genre],
    targetSec,
    strictDuration,
    titlePlacement,
    titleDurationSec: end ? Math.min(targetSec, Number(end[1] ?? end[2]) || 3) : 2.8,
    subtitles: noSubs ? 'none' : 'burn',
    silent,
    noVoice,
    noMusic,
    ambientRequested:
      !silent &&
      (ambientOnly ||
        /保留(?:原片)?(?:原声|环境声|现场声)/.test(
          soundBrief.replace(/(?:不|不要|不用|无需)保留/g, ''),
        )),
  } as const
}

// Fit the *plan*, before ordering footage. Exact centisecond totals, no
// time-warping of existing media. The caller rejects impossible schedules.
export function exactSchedule(durations: number[], target: number): number[] | null {
  if (durations.length * 2 > target || durations.length * 15 < target) return null
  const out = durations.map((d) => Math.round(d * 100))
  let delta = Math.round(target * 100) - out.reduce((n, d) => n + d, 0)
  const weights = out.map((d) => (delta > 0 ? 1500 - d : d - 200))
  let remaining = weights.reduce((n, d) => n + d, 0)
  return out.map((d, i) => {
    const weight = weights[i]!
    const change = remaining ? Math.round((delta * weight) / remaining) : 0
    remaining -= weight
    delta -= change
    return (d + change) / 100
  })
}

type PlannedShot = Pick<StudioPlan['shots'][number], 'entry' | 'exit' | 'axis' | 'direction'> & {
  anchors: string[]
  exclude: string[]
}

// Join only adjacent, explicitly continuous beats. A boundary belongs to both
// shots, but two different notes can be deliberate (e.g. a motivated reversal).
// Preserve both in that case so generation and review see the same transition.
function joinBoundary(before: PlannedShot, after: PlannedShot, cast: string[]) {
  const dropped = before.anchors.filter((name) => !after.anchors.includes(name))
  const blocked = [...dropped, ...after.exclude]
  const allowed = (value?: string) =>
    value && !blocked.some((name) => value.includes(name)) ? value : undefined
  // Don't transfer an off-screen actor's pose, even if the note uses a pronoun.
  const exit = dropped.some((name) => cast.includes(name)) ? undefined : allowed(before.exit)
  const axis = allowed(before.axis)
  const direction = allowed(before.direction)
  const entry = after.entry
  if (
    !before.exit &&
    entry &&
    after.anchors.every((name) => before.anchors.includes(name)) &&
    !before.exclude.some((name) => entry.includes(name))
  ) {
    before.exit = entry
  }
  const changes = {
    ...(exit && after.entry && exit !== after.entry ? { exit } : {}),
    ...(axis && after.axis && axis !== after.axis ? { axis } : {}),
    ...(direction && after.direction && direction !== after.direction ? { direction } : {}),
  }
  return {
    entry: after.entry ?? exit,
    axis: after.axis ?? axis,
    direction: after.direction ?? direction,
    ...(Object.keys(changes).length ? { relayFrom: changes } : {}),
  }
}

export function buildFilmPlan(
  plan: StudioPlan,
  input: { brief: string; targetSec: number },
  id: string,
  ids: ReadonlyMap<number, string>,
) {
  const rules = directorBrief(input.brief, input.targetSec)
  const { structure } = rules.strategy
  const characters = plan.bible.filter((a) => a.kind === 'character').map((a) => a.name)
  const scenes = plan.bible.filter((a) => a.kind === 'scene')
  let previous: PlannedShot | undefined
  const shots = plan.shots.map((shot, ordinal) => {
    const action = [shot.title, shot.framing, shot.action].join(' ')
    const empty = /空镜|无人空景|无人出镜|无角色入画/.test(action)
    const prior = !empty && shot.link === 'relay' ? previous : undefined
    const mentioned = new Set(plan.bible.filter((a) => action.includes(a.name)).map((a) => a.kind))
    const inferred = plan.bible.filter((a) => {
      if (mentioned.has(a.kind)) return action.includes(a.name)
      if (prior) return prior.anchors.includes(a.name)
      if (a.kind === 'style') return true
      // Only legacy plans without a link use the single-subject default.
      return !shot.link && (a.kind === 'character' ? characters.length === 1 : scenes.length === 1)
    })
    const include = new Set(shot.anchors ?? inferred.map((a) => a.name))
    const exclude = [
      ...new Set([...(shot.exclude ?? []), ...(empty ? characters : [])]),
    ]
    const anchors = [...include].filter((name) => !exclude.includes(name))
    const local = { ...shot, anchors, exclude }
    const joined = prior ? joinBoundary(prior, local, characters) : {}
    const beat = Math.round((ordinal * (structure.length - 1)) / Math.max(1, plan.shots.length - 1))
    const result = {
      ...local,
      ...joined,
      shotId: ids.get(ordinal)!,
      ordinal,
      purpose: shot.purpose || structure[beat],
      link: prior ? 'relay' : 'independent',
      ...(shot.dialogue && plan.narration
        ? {
            voiceId: shot.voiceId ?? plan.narration.voiceId,
            emotion: shot.emotion ?? plan.narration.emotion,
            speed: shot.speed ?? plan.narration.speed,
          }
        : {}),
    }
    previous = result
    return result
  })
  return {
    version: 1,
    id,
    ...rules,
    audience: plan.audience,
    goal: plan.goal,
    platform: plan.platform,
    avoid: plan.avoid ?? [],
    locks: [
      ...(rules.strictDuration ? ['duration'] : []),
      ...(rules.titlePlacement === 'end' ? ['ending'] : []),
    ],
    title: plan.title,
    narration: plan.narration,
    shots,
  }
}

export type FilmPlan = ReturnType<typeof buildFilmPlan>

export function readFilmPlan(settings: Record<string, unknown>): FilmPlan | undefined {
  const value = settings.filmPlan as FilmPlan | undefined
  return value?.version === 1 && Array.isArray(value.shots) && value.strategy ? value : undefined
}

export function filmPlanSummary(settings: Record<string, unknown>): string {
  const p = readFilmPlan(settings)
  if (!p) return ''
  return JSON.stringify({
    id: p.id,
    genre: p.genre,
    goal: p.goal,
    audience: p.audience,
    platform: p.platform,
    targetSec: p.targetSec,
    strictDuration: p.strictDuration,
    title: p.title,
    titlePlacement: p.titlePlacement,
    titleDurationSec: p.titleDurationSec,
    subtitles: p.subtitles,
    silent: p.silent,
    noMusic: p.noMusic,
    noVoice: p.noVoice,
    ambientRequested: p.ambientRequested,
    narration: settings.narration ?? p.narration,
    avoid: p.avoid,
    locks: p.locks,
    selection: p.strategy.selection,
    sound: p.strategy.sound,
    shotCount: p.shots.length,
  })
}
