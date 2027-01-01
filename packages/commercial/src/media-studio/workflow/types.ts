import type { AudioMix } from '../compose/audioMix.js'
// OCV5-1378 Media Studio DAG workflow types, port definitions, and graph validation helpers.

export type WorkflowPortType = 'text' | 'image' | 'video' | 'audio' | 'cues' | 'any'

export const WORKFLOW_NODE_KINDS = [
  'source_prompt',
  'source_asset',
  'source_music',
  'gen_image',
  'gen_video',
  'gen_tts',
  'gen_music',
  'gen_sfx',
  'proc_upscale',
  'proc_stt',
  'proc_extract_frame',
  'qa_inspect',
  'compare_select',
  'compose_cut',
] as const

export type WorkflowNodeKind = (typeof WORKFLOW_NODE_KINDS)[number]

export type ComposeEditMode = 'direct' | 'ai_first_cut' | 'ai_always'

export type WorkflowNodeStatus = 'idle' | 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled'

export interface WorkflowPortSpec {
  id: string
  label: string
  type: WorkflowPortType
  multiple?: boolean
  required?: boolean
}

export interface WorkflowNodeSpec {
  kind: WorkflowNodeKind
  label: string
  category: 'source' | 'generate' | 'process' | 'branch' | 'compose'
  description: string
  inputs: readonly WorkflowPortSpec[]
  outputs: readonly WorkflowPortSpec[]
  defaultConfig: Record<string, unknown>
}

export const WORKFLOW_NODE_SPECS: Record<WorkflowNodeKind, WorkflowNodeSpec> = {
  source_prompt: {
    kind: 'source_prompt',
    label: '提示词 / 剧本',
    category: 'source',
    description: '输入画面描述、运镜说明或口播台词，可连线驱动多个生成节点',
    inputs: [],
    outputs: [{ id: 'text', label: '文本', type: 'text', multiple: true }],
    defaultConfig: { text: '', role: 'prompt' },
  },
  source_asset: {
    kind: 'source_asset',
    label: '本地素材 / 角色设定',
    category: 'source',
    description: '引用已上传图片、音频、角色定妆照或参考图作为上游输入',
    inputs: [],
    outputs: [
      { id: 'image', label: '图像', type: 'image', multiple: true },
      { id: 'audio', label: '音频', type: 'audio', multiple: true },
      { id: 'video', label: '视频', type: 'video', multiple: true },
    ],
    defaultConfig: { assetId: '', blobSha: '', mediaKind: 'image', name: '' },
  },
  source_music: {
    kind: 'source_music',
    label: '曲库 / 原曲素材',
    category: 'source',
    description: '从平台曲库或我的音乐中选取现成背景音乐',
    inputs: [],
    outputs: [{ id: 'audio', label: '音乐', type: 'audio', multiple: true }],
    defaultConfig: { providerId: 'music-catalog', trackId: '', title: '', blobSha: '' },
  },
  gen_image: {
    kind: 'gen_image',
    label: '图像生成',
    category: 'generate',
    description: '文生图、参考图生图与图片编辑，支持 GPT Image / Nano Banana 3',
    inputs: [
      { id: 'text', label: '提示词', type: 'text' },
      { id: 'image', label: '参考图', type: 'image', multiple: true },
    ],
    outputs: [{ id: 'image', label: '成图', type: 'image', multiple: true }],
    defaultConfig: { prompt: '', provider: '', model: '', aspect: '16:9', mode: 't2i' },
  },
  gen_video: {
    kind: 'gen_video',
    label: '视频生成',
    category: 'generate',
    description: '文生视频、首尾帧图生视频或视频延长，支持 Muse / Flow Veo / Omni',
    inputs: [
      { id: 'text', label: '动作提示词', type: 'text' },
      { id: 'image', label: '首帧', type: 'image' },
      { id: 'image_end', label: '尾帧', type: 'image' },
      { id: 'image_ref', label: '角色/场景锚点', type: 'image', multiple: true },
      { id: 'video', label: '延长源视频', type: 'video' },
    ],
    outputs: [{ id: 'video', label: '视频', type: 'video', multiple: true }],
    defaultConfig: { prompt: '', provider: '', model: '', aspect: '16:9', durationSec: 5, mode: 'auto' },
  },
  gen_tts: {
    kind: 'gen_tts',
    label: 'AI 配音',
    category: 'generate',
    description: '口播旁白与角色配音，支持 MiniMax / Gemini / OpenAI / Edge TTS',
    inputs: [{ id: 'text', label: '台词文本', type: 'text' }],
    outputs: [{ id: 'audio', label: '配音音频', type: 'audio', multiple: true }],
    defaultConfig: { text: '', channel: 'minimax', voiceId: '', voice: '', speed: 1, emotion: '' },
  },
  gen_music: {
    kind: 'gen_music',
    label: 'AI 原创配乐',
    category: 'generate',
    description: '根据情绪、风格与节拍生成原创配乐（Lyria / Flow Music）',
    inputs: [{ id: 'text', label: '风格描述', type: 'text' }],
    outputs: [{ id: 'audio', label: '配乐音频', type: 'audio', multiple: true }],
    defaultConfig: { prompt: '', style: '', instrumental: true, bpm: 110, channel: 'flow-music' },
  },
  gen_sfx: {
    kind: 'gen_sfx',
    label: 'AI 音效 / 环境音',
    category: 'generate',
    description: '生成转场、氛围和拟声音效（ElevenLabs SFX / 环境音）',
    inputs: [{ id: 'text', label: '音效描述', type: 'text' }],
    outputs: [{ id: 'audio', label: '音效音频', type: 'audio', multiple: true }],
    defaultConfig: { prompt: '', seconds: 5, mode: 'sfx' },
  },
  proc_upscale: {
    kind: 'proc_upscale',
    label: '超分增强',
    category: 'process',
    description: '对画面或视频进行 1080p / 4K 画质超分增强',
    inputs: [
      { id: 'image', label: '输入图片', type: 'image' },
      { id: 'video', label: '输入视频', type: 'video' },
    ],
    outputs: [
      { id: 'image', label: '高清图片', type: 'image', multiple: true },
      { id: 'video', label: '高清视频', type: 'video', multiple: true },
    ],
    defaultConfig: { scale: '1080p' },
  },
  proc_stt: {
    kind: 'proc_stt',
    label: '字幕与节奏识别',
    category: 'process',
    description: '自动识别音视频口播时间轴并生成精准字幕 cues',
    inputs: [
      { id: 'audio', label: '输入音频', type: 'audio' },
      { id: 'video', label: '输入视频', type: 'video' },
    ],
    outputs: [
      { id: 'cues', label: '字幕轨道', type: 'cues', multiple: true },
      { id: 'text', label: '转写文本', type: 'text', multiple: true },
    ],
    defaultConfig: { language: 'zh' },
  },
  proc_extract_frame: {
    kind: 'proc_extract_frame',
    label: '视频抽帧',
    category: 'process',
    description: '从视频提取尾帧、首帧或指定时间点画面，直连下段视频首帧或参考图编辑（0 积分）',
    inputs: [{ id: 'video', label: '输入视频', type: 'video' }],
    outputs: [{ id: 'image', label: '提取帧', type: 'image', multiple: true }],
    defaultConfig: { position: 'last', offsetSec: 0.08, timeSec: 0 },
  },
  qa_inspect: {
    kind: 'qa_inspect',
    label: '视觉质检打分',
    category: 'process',
    description: '调用导演视觉模型评估构图、一致性与缺陷并透传媒体',
    inputs: [
      { id: 'image', label: '待检画面', type: 'image' },
      { id: 'video', label: '待检视频', type: 'video' },
      { id: 'image_ref', label: '一致性锚点', type: 'image', multiple: true },
      { id: 'text', label: '质检标准', type: 'text' },
    ],
    outputs: [
      { id: 'cues', label: '质检报告', type: 'cues', multiple: true },
      { id: 'image', label: '透传图片', type: 'image', multiple: true },
      { id: 'video', label: '透传视频', type: 'video', multiple: true },
    ],
    defaultConfig: { criteria: '检查画面一致性、畸变与文字错误' },
  },
  compare_select: {
    kind: 'compare_select',
    label: '多模型分支对比',
    category: 'branch',
    description: '并排对照多个上游分支产出，选定最佳版本继续流向下游（零额外扣费）',
    inputs: [
      { id: 'in_a', label: '候选 A', type: 'any' },
      { id: 'in_b', label: '候选 B', type: 'any' },
      { id: 'in_c', label: '候选 C', type: 'any' },
      { id: 'in_d', label: '候选 D', type: 'any' },
    ],
    outputs: [{ id: 'out', label: '采纳输出', type: 'any', multiple: true }],
    defaultConfig: { selectedSlot: '', mediaKind: 'image' },
  },
  compose_cut: {
    kind: 'compose_cut',
    label: '多轨合成与导出',
    category: 'compose',
    description: '将多路视频、配音、配乐、音效与字幕压制为最终成片（与精剪时间轴同步）',
    inputs: [
      { id: 'video', label: '视频轨', type: 'video', multiple: true },
      { id: 'audio', label: '音轨', type: 'audio', multiple: true },
      { id: 'cues', label: '字幕轨', type: 'cues', multiple: true },
    ],
    outputs: [{ id: 'video', label: '最终成片', type: 'video', multiple: true }],
    defaultConfig: {
      resolution: '1080p',
      subtitles: 'burn',
      ducking: true,
      grade: 'none',
      seamTrimSec: 0,
      transition: 'auto',
      transitionDurSec: 0.35,
      keepVideoAudio: false,
      editMode: 'direct',
    },
  },
}

export interface WorkflowNode {
  id: string
  projectId: string
  kind: WorkflowNodeKind
  label: string
  position: { x: number; y: number }
  config: Record<string, unknown>
  status: WorkflowNodeStatus
  stale: boolean
  activeTakeId: string | null
  outputData: Record<string, unknown> | null
  lastError: string | null
  progress: number
  progressLabel: string
  groupId: string | null
  createdAt: string
  updatedAt: string
}

export interface WorkflowEdge {
  id: string
  projectId: string
  sourceNodeId: string
  sourcePort: string
  targetNodeId: string
  targetPort: string
  createdAt?: string
}

export interface TimelineClip {
  id: string
  nodeId?: string
  takeId?: string
  blobSha?: string
  label: string
  inSec: number
  outSec: number
  durationSec: number
  transition?: 'cut' | 'fade' | 'dissolve'
  volume?: number
}

export interface TimelineAudioTrack extends AudioMix {
  clipId?: string
  clipOffsetSec?: number
  id: string
  kind: 'voice' | 'music' | 'sfx'
  nodeId?: string
  takeId?: string
  label: string
  startSec: number
  durationSec: number
  inSec?: number
  outSec?: number
  gain: number
  ducking?: boolean
  muted?: boolean
  fadeInSec?: number
  fadeOutSec?: number
}

export interface WorkflowTimeline {
  captionTrack?: import('./captionTrack.js').CaptionTrack
  revisionId?: string
  /** Absent on legacy projects; manual empty tracks are intentional deletions. */
  audioMode?: 'auto' | 'manual'
  clipMode?: 'auto' | 'manual'
  keepVideoAudio?: boolean
  clipAudioGainDb?: number
  exportMode?: 'timeline'
  composeNodeId?: string
  clips: TimelineClip[]
  audioTracks: TimelineAudioTrack[]
  subtitles: 'burn' | 'srt' | 'none'
  resolution: '1080p' | '720p' | 'vertical'
  editedBy?: 'user' | 'agent' | 'editor_agent'
  editSummary?: string
  editedAt?: string
}

export function isUserLockedTimeline(
  timeline: Partial<WorkflowTimeline> | null | undefined,
  composeNodeId?: string,
): boolean {
  if (!timeline) return false
  if (composeNodeId && timeline.composeNodeId && timeline.composeNodeId !== composeNodeId) {
    return false
  }
  if (timeline.captionTrack) return true
  if (timeline.editedBy !== 'user' && timeline.editedBy !== 'agent') return false
  return timeline.clipMode === 'manual' || timeline.audioMode === 'manual' ||
    (timeline.clips?.length ?? 0) > 0 || (timeline.audioTracks?.length ?? 0) > 0
}

export interface WorkflowTemplateNode {
  refId: string
  kind: WorkflowNodeKind
  label: string
  position: { x: number; y: number }
  config: Record<string, unknown>
  groupId?: string | null
}

export interface WorkflowTemplateEdge {
  sourceRef: string
  sourcePort: string
  targetRef: string
  targetPort: string
}

export interface WorkflowTemplate {
  id: string
  name: string
  description: string
  category: string
  builtin: boolean
  graph: {
    nodes: WorkflowTemplateNode[]
    edges: WorkflowTemplateEdge[]
  }
  createdAt?: string
}

export interface DirectorStep {
  id: string
  kind: 'thinking' | 'tool' | 'node'
  /** UTF-16 offset in visible reply; older rows keep all text in the final answer. */
  textOffset?: number
  title: string
  tool?: string
  status: 'running' | 'done' | 'failed'
  summary?: string
  detail?: string
  targetNodeIds?: string[]
  durationMs?: number
  startedAt: number
  finishedAt?: number
}

export interface DirectorReference {
  key: string
  kind: string
  label: string
  nodeId?: string
  assetId?: string
  documentText?: string
}

export interface DirectorTurnRecord {
  id: string
  projectId: string
  role: 'user' | 'assistant'
  text: string
  references: DirectorReference[]
  steps: DirectorStep[]
  status: 'streaming' | 'done' | 'failed' | 'canceled'
  model: string
  costCredits: string
  createdAt: string
  updatedAt: string
}

export interface WorkflowGraphView {
  branchTimelines?: Record<string, WorkflowTimeline>
  cutHistory?: { revisionId: string; composeNodeId?: string; createdAt: string; label: string }[]
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
  timeline: WorkflowTimeline
  directorTurns: DirectorTurnRecord[]
}

export function isWorkflowNodeKind(v: unknown): v is WorkflowNodeKind {
  return typeof v === 'string' && (WORKFLOW_NODE_KINDS as readonly string[]).includes(v)
}

export function portTypeOf(kind: WorkflowNodeKind, direction: 'in' | 'out', portId: string): WorkflowPortType | null {
  const spec = WORKFLOW_NODE_SPECS[kind]
  const list = direction === 'in' ? spec.inputs : spec.outputs
  return list.find((p) => p.id === portId)?.type ?? null
}

export function portsCompatible(sourceType: WorkflowPortType, targetType: WorkflowPortType): boolean {
  if (sourceType === 'any' || targetType === 'any') return true
  return sourceType === targetType
}

/** Validate a full edge set for port compatibility and DAG acyclicity (Kahn's algorithm). */
export function validateWorkflowDag(
  nodes: readonly Pick<WorkflowNode, 'id' | 'kind'>[],
  edges: readonly Pick<WorkflowEdge, 'sourceNodeId' | 'sourcePort' | 'targetNodeId' | 'targetPort'>[],
): { ok: true; order: string[] } | { ok: false; error: string } {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const inDegree = new Map<string, number>()
  const adj = new Map<string, string[]>()
  for (const n of nodes) {
    inDegree.set(n.id, 0)
    adj.set(n.id, [])
  }
  for (const e of edges) {
    if (e.sourceNodeId === e.targetNodeId) {
      return { ok: false, error: '节点不能连接到自身' }
    }
    const src = byId.get(e.sourceNodeId)
    const dst = byId.get(e.targetNodeId)
    if (!src || !dst) {
      return { ok: false, error: '连线引用了不存在的节点' }
    }
    const srcType = portTypeOf(src.kind, 'out', e.sourcePort)
    const dstType = portTypeOf(dst.kind, 'in', e.targetPort)
    if (!srcType || !dstType) {
      return { ok: false, error: `端口不存在：${src.kind}.${e.sourcePort} → ${dst.kind}.${e.targetPort}` }
    }
    if (!portsCompatible(srcType, dstType)) {
      return { ok: false, error: `端口类型不兼容：${srcType} 无法连接到 ${dstType}` }
    }
    adj.get(src.id)!.push(dst.id)
    inDegree.set(dst.id, (inDegree.get(dst.id) ?? 0) + 1)
  }
  const queue: string[] = []
  for (const [id, deg] of inDegree) if (deg === 0) queue.push(id)
  const order: string[] = []
  while (queue.length > 0) {
    const cur = queue.shift()!
    order.push(cur)
    for (const next of adj.get(cur) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 1) - 1
      inDegree.set(next, nextDeg)
      if (nextDeg === 0) queue.push(next)
    }
  }
  if (order.length !== nodes.length) {
    return { ok: false, error: '工作流存在循环依赖，无法执行' }
  }
  return { ok: true, order }
}

/** Collect all strict downstream descendants of the given seed node IDs. */
export function collectDownstream(
  seedIds: readonly string[],
  edges: readonly Pick<WorkflowEdge, 'sourceNodeId' | 'targetNodeId'>[],
): string[] {
  const adj = new Map<string, string[]>()
  for (const e of edges) {
    const list = adj.get(e.sourceNodeId) ?? []
    list.push(e.targetNodeId)
    adj.set(e.sourceNodeId, list)
  }
  const visited = new Set<string>()
  const queue = [...seedIds]
  while (queue.length > 0) {
    const cur = queue.shift()!
    for (const next of adj.get(cur) ?? []) {
      if (!visited.has(next)) {
        visited.add(next)
        queue.push(next)
      }
    }
  }
  return [...visited]
}

function numberedLabelRank(label: string): number | null {
  const s = label.trim()
  if (!s) return null
  const m =
    /(?:第\s*)?(?:镜头?|配音|口播|旁白|解说|台词|字幕|分镜|片段)\s*0*(\d+)/.exec(s) ??
    /(?:^|[\s·\-_/（(【\[])(?:shot|scene|clip|part|seg(?:ment)?|tts|stt|s)\s*[-_#]?\s*0*(\d+)(?:$|[^0-9])/i.exec(s) ??
    /^0*(\d+)(?:[\s.、·\-_|｜:：）)】\]]|$)/.exec(s) ??
    /(?:[\s·\-_])0*(\d+)$/.exec(s)
  if (!m) return null
  const n = Number(m[1])
  return Number.isFinite(n) ? n : null
}

// A transaction gives all new edges the same timestamp. Random UUID order
// is not edit order. Keep other ports untouched (notably first/end frames).
export function orderCompositionEdges(nodes: readonly WorkflowNode[], edges: readonly WorkflowEdge[]): WorkflowEdge[] {
  const ordered = [...edges]
  const byId = new Map(nodes.map(n => [n.id, n]))
  const audioInputByTarget = new Map<string, string>()
  for (const e of edges) {
    if (e.targetPort === 'audio' && !audioInputByTarget.has(e.targetNodeId)) {
      audioInputByTarget.set(e.targetNodeId, e.sourceNodeId)
    }
  }
  for (const cut of nodes) {
    if (cut.kind !== 'compose_cut') continue

    // 1. Video edges: preserve exact legacy contract (videoOrder -> numbered gen_video storyboard labels).
    const videoIndexes = edges.flatMap((e, i) => e.targetNodeId === cut.id && e.targetPort === 'video' ? [i] : [])
    if (videoIndexes.length >= 2) {
      const clips = videoIndexes.map(i => edges[i]!)
      const ids = Array.isArray(cut.config.videoOrder) ? cut.config.videoOrder : []
      const ranks = new Map(ids.map((id, i) => [id, i]))
      let shouldSort = ranks.size > 0
      if (!shouldSort) {
        // Legacy storyboard expansions use numbered shot labels. Never infer
        // an order for arbitrary manual or mixed branches.
        for (const edge of clips) {
          const source = byId.get(edge.sourceNodeId)
          const match = source?.kind === 'gen_video' && /^镜(?:头\s*)?(\d+)(?: · .+)? 视频$/.exec(source.label)
          if (match) ranks.set(edge.sourceNodeId, Number(match[1]))
        }
        shouldSort = new Set(ranks.values()).size === clips.length
      }
      if (shouldSort) {
        const rank = (e: WorkflowEdge) => ranks.get(e.sourceNodeId) ?? Number.MAX_SAFE_INTEGER
        clips.sort((a, b) => rank(a) - rank(b))
        videoIndexes.forEach((at, i) => { ordered[at] = clips[i]! })
      }
    }

    // 2. Audio & cues edges: explicit audioOrder/cuesOrder -> numbered labels -> canvas layout -> original order.
    const audioOrderIds = Array.isArray(cut.config.audioOrder) ? cut.config.audioOrder : []
    const audioOrderRanks = new Map(audioOrderIds.map((id, i) => [id, i]))
    for (const port of ['audio', 'cues'] as const) {
      const portIndexes = edges.flatMap((e, i) => e.targetNodeId === cut.id && e.targetPort === port ? [i] : [])
      if (portIndexes.length < 2) continue
      const explicitIds =
        port === 'audio'
          ? audioOrderIds
          : Array.isArray(cut.config.cuesOrder)
            ? cut.config.cuesOrder
            : []
      const explicitRanks = new Map(explicitIds.map((id, i) => [id, i]))
      const entries = portIndexes.map((origIdx, seq) => {
        const edge = edges[origIdx]!
        const src = byId.get(edge.sourceNodeId)
        const upstreamAudioId = port === 'cues' ? audioInputByTarget.get(edge.sourceNodeId) : undefined
        const explicitRank =
          explicitRanks.get(edge.sourceNodeId) ??
          (upstreamAudioId ? audioOrderRanks.get(upstreamAudioId) : undefined) ??
          Number.MAX_SAFE_INTEGER
        const directNum = src ? numberedLabelRank(src.label) : null
        const upstreamNum =
          directNum === null && upstreamAudioId
            ? numberedLabelRank(byId.get(upstreamAudioId)?.label ?? '')
            : null
        const numRank = directNum ?? upstreamNum
        const pos = src?.position ?? { x: 0, y: 0 }
        const rowBucket = Math.round(pos.y / 60)
        return {
          edge,
          explicitRank,
          hasNum: numRank !== null ? 0 : 1,
          numRank: numRank ?? Number.MAX_SAFE_INTEGER,
          rowBucket,
          x: pos.x,
          y: pos.y,
          seq,
        }
      })
      entries.sort(
        (a, b) =>
          a.explicitRank - b.explicitRank ||
          a.hasNum - b.hasNum ||
          a.numRank - b.numRank ||
          a.rowBucket - b.rowBucket ||
          a.x - b.x ||
          a.y - b.y ||
          a.seq - b.seq,
      )
      portIndexes.forEach((at, i) => { ordered[at] = entries[i]!.edge })
    }
  }
  return ordered
}

export const DEFAULT_TIMELINE: WorkflowTimeline = {
  clips: [],
  audioTracks: [],
  subtitles: 'burn',
  resolution: '1080p',
}
