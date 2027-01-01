// OCV5-593 media studio — mirrors the commercial /api/studio/* contract
// (packages/commercial/src/media-studio/{store,http}.ts and providers/registry.ts).

export type StudioStatus =
  | 'draft'
  | 'planning'
  | 'running'
  | 'awaiting_user'
  | 'composing'
  | 'done'
  | 'failed'
  | 'paused'
  | 'canceled'

export type StudioAspect = '16:9' | '9:16' | '1:1'

/** Read-only projection on list results; an older film survives a new attempt. */
export interface StudioProjectSummary {
  shotCount: number
  readyCount: number
  running: number
  failed: number
  stale: boolean
  filmTakeId: string | null
  version: number | null
  durationMs: number | null
  coverSha: string | null
  coverUrl?: string
}

export interface StudioProject {
  summary?: StudioProjectSummary
  id: string
  title: string
  brief: string
  status: StudioStatus
  autonomy: 'max' | 'confirm'
  aspect: StudioAspect
  fps: number
  targetSec: number
  /** bigint columns arrive as decimal strings */
  budgetCredits: string
  spentCredits: string
  reservedCredits: string
  settings: Record<string, unknown>
  rev: number
  createdAt: string
  updatedAt: string
}

export interface StudioShot {
  id: string
  ordinal: number
  spec: Record<string, unknown>
  status: 'planned' | 'generating' | 'qa' | 'needs_user' | 'ready' | 'failed'
  activeTakeId: string | null
}

export interface StudioLine {
  id: string
  shotId: string | null
  ordinal: number
  speakerAssetId: string | null
  text: string
  emotion: string | null
  speed: number | null
  status: string
  activeTakeId: string | null
}

export interface StudioAsset {
  id: string
  kind: 'character' | 'scene' | 'style' | 'voice' | 'reference' | 'upload'
  name: string
  locked: boolean
  descriptor: string | null
  blobSha: string | null
  voiceId: string | null
  meta: Record<string, unknown>
  createdAt: string
}

export interface StudioTake {
  id: string
  ownerKind: 'shot_frame' | 'shot_video' | 'line' | 'music' | 'bible' | 'final'
  ownerId: string
  version: number
  provider: string
  model: string
  op: string
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled'
  errorCode: string | null
  costCredits: string
  qa: Record<string, unknown> | null
  blobSha: string | null
  createdAt: string
  finishedAt: string | null
  /** Candidate provenance only, not the provider's private take metadata. */
  sourceAssetId?: string | null
  /** Music takes only (OCV5-591 M1): licence snapshot and track card. */
  music?: { license: Record<string, unknown> | null; track: Record<string, unknown> | null } | null
  /** The media's real length when known (OCV5-591 A2-1c-2); narration is placed by it. */
  durationMs?: number | null
  /** Final takes only (OCV5-591 A2-1c-2): export format, CC BY credits, the .srt beside the film. */
  final?: {
    detached?: boolean | null
    revisionId?: string | null
    finalAvReview?: Record<string, unknown> | null
    qa?: Record<string, unknown> | null
    finish?: { intro: boolean; score: boolean; adjusted: number } | null
    masterAssetId?: string | null
    previewAssetId?: string | null
    previewSha?: string | null
    variant: ExportVariant | null
    variantKey: string | null
    credits: FilmCredit[] | null
    srtSha: string | null
  } | null
}

export type ExportResolution = '1080p' | '720p' | 'vertical'
export type ExportSubtitles = 'burn' | 'srt' | 'none'
export interface ExportVariant {
  resolution: ExportResolution
  subtitles: ExportSubtitles
}

/** A CC BY item in a film and the attribution its licence asks for, verbatim. */
export interface FilmCredit {
  kind: 'music'
  title: string
  attributionText: string
  license: string
}

export interface StudioEvent {
  id: string
  ts: string
  type: string
  payload: Record<string, unknown> | null
}

export interface StudioProjectView {
  project: StudioProject
  shots: StudioShot[]
  lines: StudioLine[]
  assets: StudioAsset[]
  takes: StudioTake[]
  moreTakesPossible?: boolean
  events: StudioEvent[]
  /** OCV5-591 A2-1b-2: annotations the user sent (drafts stay in the tab until sent). */
  annotations?: StudioAnnotation[]
  /** OCV5-1378: DAG workflow graph, editable timeline, and live director turns. */
  workflow?: import('./workflowTypes').WorkflowGraphView
  /** OCV5-1378: built-in & user-saved workflow templates. */
  workflowTemplates?: {
    builtins: import('./workflowTypes').WorkflowTemplate[]
    mine: import('./workflowTypes').WorkflowTemplate[]
  }
}

/** A sent annotation and what the director agent made of it (OCV5-593 FE-7b). */
export interface StudioAnnotation {
  id: string
  targetKind: 'shot' | 'line' | 'music' | 'final' | 'asset' | 'project'
  targetId: string
  takeId: string | null
  kind: 'point' | 'box' | 'range' | 'text'
  tStartMs: number | null
  tEndMs: number | null
  geom: { x: number; y: number; w?: number; h?: number } | null
  text: string
  status: 'draft' | 'sent' | 'applied' | 'rejected'
  interpretation: {
    reply?: boolean | null
    jobs?: import('./creative').Job[] | null
    sharedAudio?: boolean | null
    quotes?: number[] | null
    op: string | null
    explanation: string | null
    confidence: number | null
    state: 'running' | 'done' | 'failed' | null
    error: string | null
  } | null
  appliedTakeId: string | null
  createdAt: string
}

export interface StudioProjectPage {
  projects: StudioProject[]
  next: string | null
}

export type MediaKind = 'image' | 'video' | 'voice' | 'music'
export type ProviderState = 'ready' | 'unconfigured' | 'disabled' | 'offline'

export type ProviderModelPricing =
  | { mode: 'fixed'; credits: number }
  | {
      mode: 'per_second'
      creditsPerSec: number
      additionalRate?: { afterSec: number; creditsPerSec: number }
      minSec?: number
      maxSec?: number
    }
  | { mode: 'quote'; maxCredits: number; minSec?: number; maxSec?: number; note?: string }

export interface ProviderModel {
  id: string
  label: string
  ops: string[]
  isDefault?: boolean
  pricing?: ProviderModelPricing
  maxSources?: number
  durationStep?: number
  maxEndFrameSec?: number
}

export interface ProviderInfo {
  id: string
  label: string
  state: ProviderState
  reason?: string
  models: ProviderModel[]
  /** Curated music catalog only; independent of the current filters. */
  trackCount?: number
  empty?: boolean
}

export interface ProviderKindView {
  kind: MediaKind
  state: 'ready' | 'offline' | 'unconfigured'
  reason?: string
  providers: ProviderInfo[]
}

export interface DirectorModelOption {
  id: string
  label: string
}

export interface ProvidersView {
  /** Older masters omit this group. Only explicit false pauses a surface. */
  filmFeatures?: Partial<Record<'preview' | 'revisions' | 'candidates' | 'review' | 'works', boolean>>
  creative?: {
    sound?: { voice: boolean }
    audioOnly?: boolean
    sharedAudio?: boolean
    audioReady?: boolean
    openaiReady?: boolean
    apiMusicReady?: boolean
    subscriptionMusic?: boolean
    sharedEdge?: boolean
    sharedUpscale?: boolean
    sfx: boolean
    ambient?: boolean
    engine: boolean
    edge: boolean
    upscale: boolean
    upscaleMode?: 'flow' | 'local' | 'off'
    localUpscaleFallback?: boolean
    pooled?: boolean
  }
  kinds: ProviderKindView[]
  directorModels?: DirectorModelOption[]
}

export type StudioVoiceChannel = 'minimax' | 'gemini' | 'openai' | 'edge'
export type StudioVoiceChannelFilter = StudioVoiceChannel | 'all'
export type StudioVoiceSource = 'system' | 'owned' | 'builtin'
export type StudioVoiceGender = 'female' | 'male' | 'neutral'

export interface StudioVoiceItem {
  id: string
  name: string
  channel: StudioVoiceChannel
  source: StudioVoiceSource
  description: string[]
  language?: string
  gender?: StudioVoiceGender
  tags?: string[]
  ready: boolean
  score?: number
}

export interface StudioVoicesResponse {
  voices: StudioVoiceItem[]
  total: number
  mode: 'semantic' | 'lexical' | 'list'
  channels: Record<StudioVoiceChannel, { ready: boolean; count: number }>
}

export interface StudioVoicesQuery {
  channel?: StudioVoiceChannelFilter
  q?: string
  limit?: number
  includeUnavailable?: boolean
}

export const ACTIVE_STATUSES: ReadonlySet<StudioStatus> = new Set([
  'planning',
  'running',
  'composing',
])
