import { CircleAlert, Coins, Loader2, PlugZap, RefreshCw, Sparkles } from 'lucide-react'
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'

import { StudioApiError, studioApi, studioErrorText } from '../../lib/studio/api'
import type { FlowAspect, FlowDraft, FlowGenerate, FlowMode } from '../../lib/studio/flow'
import { formatCredits } from '../../lib/studio/format'
import type { ProvidersView, StudioProjectView } from '../../lib/studio/types'
import type { AuthSession } from '../../lib/types'
import {
  AspectSelector,
  DurationField,
  FLOW_PROMPT_MAX,
  ModeSelector,
  ModelSelector,
  ShotBindingField,
  availableProjectCredits,
  clampInt,
  cloneSources,
  coerceAspect,
  computeMaxCredits,
  durationSpecFor,
  flowKindOf,
  flowProviderFor,
  isTerminalStatus,
  isVeoModel,
  maxSourcesFor,
  modeAllowsSources,
  modeMetaOf,
  modeNeedsSources,
  modePromptOptional,
  modelSupportsMode,
  pickDefaultModel,
  projectBlockReason,
  providerBlockMessage,
} from './StudioFlowFields'
import { StudioFlowSources } from './StudioFlowSources'
import './StudioFlowComposer.css'

export interface StudioFlowComposerProps {
  auth: AuthSession
  view: StudioProjectView
  providers: ProvidersView
  selected: string[]
  contextual?: boolean
  seed: { seq: number; draft: Partial<FlowDraft> } | null
  onSubmitted: (assetId: string) => void
  onRefresh: () => void
}

interface RetrySnapshot {
  key: string
  body: FlowGenerate
}

const noSubscription = () => () => {}

function subscribeOnline(callback: () => void) {
  if (typeof window === 'undefined') return () => {}
  window.addEventListener('online', callback)
  window.addEventListener('offline', callback)
  return () => {
    window.removeEventListener('online', callback)
    window.removeEventListener('offline', callback)
  }
}

function getOnlineSnapshot() {
  return typeof navigator === 'undefined' ? true : navigator.onLine !== false
}

export function newRequestId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID()
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = Math.floor(Math.random() * 16)
    const v = ch === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

function isRetryableNetworkError(err: unknown): boolean {
  if (err instanceof StudioApiError) {
    return err.status === 0 || err.status === 408 || err.status >= 500
  }
  return true
}

function initialModeFor(providers: ProvidersView, seed: StudioFlowComposerProps['seed']): FlowMode {
  // A director's seed without a media type is an image draft. Never silently turn
  // that into a more expensive video because the image provider went offline.
  if (seed) return seed.draft.mode ?? 't2i'
  if (flowProviderFor(providers, 'image')?.state === 'ready') return 't2i'
  if (flowProviderFor(providers, 'video')?.state === 'ready') return 't2v'
  return 't2i'
}

// Project keyframes and shot videos have their own routing. A ready project
// model is not a substitute for a Flow canvas request, even when Flow is down.
function projectModelHint(providers: ProvidersView, kind: 'image' | 'video') {
  const op = kind === 'image' ? 'image.generate' : 'video.from_image'
  const other = providers.kinds.find((k) => k.kind === kind)?.providers.find(
    (p) => p.id !== 'flow-' + kind && p.state === 'ready' && p.models.some((m) => m.ops.includes(op)),
  )
  if (!other) return null
  const usage = kind === 'image' ? '设定与关键帧' : '镜头视频'
  return `${usage}可在「项目设置」选择 ${other.label}，这里不会自动切换。`
}

function projectFlowModel(project: StudioProjectView['project'], kind: 'image' | 'video') {
  const model = project.settings?.[kind + 'Model']
  return project.settings?.[kind + 'Provider'] === 'flow-' + kind && typeof model === 'string' && model
    ? model : undefined
}

function FlowComposerInner(props: StudioFlowComposerProps & { epoch: number }) {
  const { auth, view, providers, selected, seed, onRefresh, epoch } = props
  const { project } = view
  const promptId = useId()
  const online = useSyncExternalStore(subscribeOnline, getOnlineSnapshot, () => true)

  const validSelected = useMemo(
    () => [...new Set(selected)].filter((id) => view.shots.some((s) => s.id === id)),
    [selected, view.shots],
  )
  const rawSelectedKey = useMemo(() => [...new Set(selected)].join('\u0000'), [selected])

  const [mode, setMode] = useState<FlowMode>(() => initialModeFor(providers, seed))
  const [modelId, setModelId] = useState<string>(() => {
    const initMode = initialModeFor(providers, seed)
    const initProvider = flowProviderFor(providers, flowKindOf(initMode))
    const models = initProvider?.state === 'ready' ? initProvider.models : []
    return seed?.draft.model ?? projectFlowModel(project, flowKindOf(initMode)) ??
      pickDefaultModel(models, initMode)?.id ?? ''
  })
  const [aspect, setAspect] = useState<FlowAspect>(() => {
    const initMode = initialModeFor(providers, seed)
    return coerceAspect(seed?.draft.aspect ?? project.aspect, flowKindOf(initMode))
  })
  const [durationSec, setDurationSec] = useState<number>(() => {
    const initMode = initialModeFor(providers, seed)
    const initProvider = flowProviderFor(providers, flowKindOf(initMode))
    const models = initProvider?.state === 'ready' ? initProvider.models : []
    const found = models.find((m) => m.id === modelId && modelSupportsMode(m, initMode))
    const spec = durationSpecFor(found ?? null)
    return typeof seed?.draft.durationSec === 'number'
      ? clampInt(seed.draft.durationSec, spec.min, spec.max)
      : spec.defaultSec
  })
  const [durationTouched, setDurationTouched] = useState<boolean>(
    () => typeof seed?.draft.durationSec === 'number',
  )
  const [prompt, setPrompt] = useState<string>(() => seed?.draft.prompt ?? '')
  const [embedSvg, setEmbedSvg] = useState<boolean>(() => seed?.draft.embedSvg ?? true)
  const [sources, setSources] = useState<FlowDraft['sources']>(() =>
    seed?.draft.sources ? cloneSources(seed.draft.sources) : [],
  )
  const [boundShotId, setBoundShotId] = useState<string | undefined>(() => {
    if (seed && 'targetShotId' in seed.draft) return seed.draft.targetShotId
    return validSelected.length === 1 ? validSelected[0] : undefined
  })
  const [sourcesBusy, setSourcesBusy] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [retryState, setRetryState] = useState<RetrySnapshot | null>(null)

  const latestRef = useRef(props)
  const inflightRef = useRef<symbol | null>(null)
  const lastSelectedKeyRef = useRef(rawSelectedKey)
  const lastSeedSeqRef = useRef<number | null>(seed ? seed.seq : null)

  useLayoutEffect(() => {
    latestRef.current = props
  })

  const terminal = isTerminalStatus(project.status)
  useLayoutEffect(() => {
    if (terminal) {
      inflightRef.current = null
      setSubmitting(false)
    }
  }, [terminal])

  useLayoutEffect(
    () => () => {
      inflightRef.current = null
    },
    [],
  )

  // Follow explicit canvas selection changes without silently rebinding when a bound shot is removed.
  useEffect(() => {
    if (rawSelectedKey === lastSelectedKeyRef.current) return
    lastSelectedKeyRef.current = rawSelectedKey
    if (validSelected.length === 1) {
      setBoundShotId(validSelected[0])
    } else if (validSelected.length === 0) {
      setBoundShotId(undefined)
    } else {
      setBoundShotId((prev) => (prev && validSelected.includes(prev) ? prev : undefined))
    }
  }, [rawSelectedKey, validSelected])

  // Apply regeneration / director draft seeds strictly once per seq.
  useEffect(() => {
    if (!seed || seed.seq === lastSeedSeqRef.current) return
    lastSeedSeqRef.current = seed.seq
    const d = seed.draft
    const nextMode = d.mode ?? mode
    const nextKind = flowKindOf(nextMode)
    const nextProvider = flowProviderFor(providers, nextKind)
    const nextModels = nextProvider?.state === 'ready' ? nextProvider.models : []
    const configured = projectFlowModel(project, nextKind)
    const requestedModel = d.model ?? configured ?? modelId
    const resolvedModel =
      nextModels.find((m) => m.id === requestedModel && modelSupportsMode(m, nextMode)) ??
      pickDefaultModel(nextModels, nextMode)
    const nextSpec = durationSpecFor(resolvedModel)

    setMode(nextMode)
    setModelId(d.model ?? configured ?? resolvedModel?.id ?? '')
    setAspect(coerceAspect(d.aspect ?? aspect, nextKind))
    if (typeof d.durationSec === 'number') {
      setDurationSec(clampInt(d.durationSec, nextSpec.min, nextSpec.max))
      setDurationTouched(true)
    } else if (nextKind === 'video') {
      if (d.mode !== undefined || d.model !== undefined) {
        setDurationSec(nextSpec.defaultSec)
        setDurationTouched(false)
      } else {
        setDurationSec((prev) => clampInt(prev, nextSpec.min, nextSpec.max))
      }
    }
    if (typeof d.prompt === 'string') setPrompt(d.prompt)
    if (typeof d.embedSvg === 'boolean') setEmbedSvg(d.embedSvg)
    if (Array.isArray(d.sources)) setSources(cloneSources(d.sources))
    if ('targetShotId' in d) setBoundShotId(d.targetShotId)
    if (!modeAllowsSources(nextMode)) setSourcesBusy(false)
    setError(null)
    setRetryState(null)
    // Intentionally keyed on seed identity/seq so user edits are never clobbered on polls.
  }, [seed, providers, mode, modelId, aspect, project.settings])

  const kind = flowKindOf(mode)
  const imageProvider = flowProviderFor(providers, 'image')
  const videoProvider = flowProviderFor(providers, 'video')
  const activeProvider = kind === 'image' ? imageProvider : videoProvider
  const readyModels = useMemo(
    () => (activeProvider?.state === 'ready' ? activeProvider.models : []),
    [activeProvider],
  )
  const selectedModel = useMemo(() => {
    const picked = readyModels.find((m) => m.id === modelId && modelSupportsMode(m, mode))
    return modelId ? picked ?? null : pickDefaultModel(readyModels, mode)
  }, [readyModels, modelId, mode])

  const durationSpec = durationSpecFor(selectedModel)
  if (mode === 'i2v' && sources.length > 1) durationSpec.max = Math.min(durationSpec.max, 10)
  const supportedSeconds = isVeoModel(selectedModel?.id ?? '')
    ? Math.ceil(durationSec / 2) * 2
    : durationSec
  const effectiveDuration =
    kind === 'video' ? clampInt(supportedSeconds, durationSpec.min, durationSpec.max) : undefined
  const maxCredits = computeMaxCredits(
    kind,
    selectedModel,
    effectiveDuration ?? durationSpec.defaultSec,
  )

  const needsSources = modeNeedsSources(mode)
  const allowsSources = modeAllowsSources(mode)
  const promptOptional = modePromptOptional(mode)
  const effectiveSources = useMemo(() => (allowsSources ? sources : []), [allowsSources, sources])
  const maxSources = maxSourcesFor(mode, selectedModel?.id ?? '')
  const sourcesTooFew = needsSources && effectiveSources.length < 1
  const sourcesTooMany = allowsSources && effectiveSources.length > maxSources

  const promptTrimmed = prompt.trim()
  const promptTooLong = promptTrimmed.length > FLOW_PROMPT_MAX

  const boundShotInvalid = Boolean(boundShotId && !view.shots.some((s) => s.id === boundShotId))

  const rawAvailable = availableProjectCredits(project)
  const displayAvailable = rawAvailable > 0n ? rawAvailable : 0n
  const overBudget = maxCredits !== null && BigInt(maxCredits) > rawAvailable

  const projectBlock = projectBlockReason(project)
  const browserOfflineBlock = online ? null : '当前网络已离线，请恢复网络后再试。'
  const providerBlock = providerBlockMessage(activeProvider, kind)
  const topBlocker = projectBlock ?? browserOfflineBlock ?? providerBlock
  const showProviderBlock = !projectBlock && online && !!providerBlock
  const alternative = showProviderBlock && project.status === 'draft' && props.contextual
    ? projectModelHint(providers, kind) : null

  const modelUnavailableForMode =
    !providerBlock && activeProvider?.state === 'ready' && !selectedModel
  const pricingMissing = Boolean(selectedModel && maxCredits === null)

  const currentKey = useMemo(
    () =>
      JSON.stringify({
        mode,
        prompt: promptTrimmed,
        aspect,
        model: selectedModel?.id ?? '',
        durationSec: effectiveDuration ?? null,
        embedSvg: mode === 'svg' ? embedSvg : null,
        sources: effectiveSources,
        targetShotId: boundShotId ?? null,
        maxCredits,
      }),
    [
      mode,
      promptTrimmed,
      aspect,
      selectedModel?.id,
      effectiveDuration,
      embedSvg,
      effectiveSources,
      boundShotId,
      maxCredits,
    ],
  )
  const hasMatchingRetry = Boolean(retryState && retryState.key === currentKey)

  const canSubmit =
    !topBlocker &&
    !submitting &&
    !sourcesBusy &&
    Boolean(selectedModel) &&
    maxCredits !== null &&
    !overBudget &&
    (promptOptional || promptTrimmed.length >= 1) &&
    !promptTooLong &&
    !sourcesTooFew &&
    !sourcesTooMany &&
    !boundShotInvalid

  const clearFeedback = useCallback(() => {
    setError(null)
    setRetryState(null)
  }, [])

  const handleModeChange = (nextMode: FlowMode) => {
    if (nextMode === mode) return
    const nextKind = flowKindOf(nextMode)
    const nextProvider = nextKind === 'image' ? imageProvider : videoProvider
    const nextModels = nextProvider?.state === 'ready' ? nextProvider.models : []
    const configured = projectFlowModel(project, nextKind)
    const current = nextModels.find((m) => m.id === modelId && modelSupportsMode(m, nextMode))
    const nextId = current?.id ?? configured ?? pickDefaultModel(nextModels, nextMode)?.id ?? ''
    const nextModel = nextModels.find((m) => m.id === nextId && modelSupportsMode(m, nextMode))

    setMode(nextMode)
    setModelId(nextId)
    setAspect((prev) => coerceAspect(prev, nextKind))
    if (nextKind === 'video') {
      const nextSpec = durationSpecFor(nextModel ?? null)
      setDurationSec((prev) =>
        durationTouched ? clampInt(prev, nextSpec.min, nextSpec.max) : nextSpec.defaultSec,
      )
    }
    if (!modeAllowsSources(nextMode)) setSourcesBusy(false)
    clearFeedback()
  }

  const handleModelChange = (nextModelId: string) => {
    if (nextModelId === selectedModel?.id) return
    const nextModel = readyModels.find((m) => m.id === nextModelId) ?? null
    if (!nextModel || !modelSupportsMode(nextModel, mode)) return
    setModelId(nextModel.id)
    if (kind === 'video') {
      const nextSpec = durationSpecFor(nextModel)
      setDurationSec((prev) =>
        durationTouched ? clampInt(prev, nextSpec.min, nextSpec.max) : nextSpec.defaultSec,
      )
    }
    clearFeedback()
  }

  const handleSourcesChange = useCallback(
    (next: FlowDraft['sources']) => {
      setSources(cloneSources(next))
      clearFeedback()
    },
    [clearFeedback],
  )

  const handleTrimSources = () => {
    setSources((prev) => cloneSources(prev.slice(0, maxSources)))
    clearFeedback()
  }

  async function submit(forceNewRequest = false) {
    if (inflightRef.current || sourcesBusy || !canSubmit || !selectedModel || maxCredits === null) {
      return
    }
    if (auth.snapshot().epoch !== epoch) return

    const token = Symbol('flow-submit')
    inflightRef.current = token
    const isCurrent = () =>
      inflightRef.current === token &&
      auth.snapshot().epoch === epoch &&
      latestRef.current.auth === auth &&
      latestRef.current.view.project.id === project.id

    const frozenKey = currentKey
    const reuse = !forceNewRequest && retryState && retryState.key === frozenKey
    const frozenBody: FlowGenerate = reuse
      ? {
          ...retryState.body,
          sources: cloneSources(retryState.body.sources),
        }
      : {
          mode,
          prompt: promptTrimmed,
          aspect,
          model: selectedModel.id,
          ...(effectiveDuration !== undefined ? { durationSec: effectiveDuration } : {}),
          ...(mode === 'svg' ? { embedSvg } : {}),
          sources: cloneSources(effectiveSources),
          ...(boundShotId ? { targetShotId: boundShotId } : {}),
          requestId: newRequestId(),
          maxCredits,
        }

    setSubmitting(true)
    setError(null)
    try {
      const res = await studioApi.generateFlow(auth, project.id, frozenBody)
      if (!isCurrent()) return
      setRetryState(null)
      setError(null)
      latestRef.current.onSubmitted(res.assetId)
    } catch (err) {
      if (!isCurrent()) return
      setError(studioErrorText(err))
      if (isRetryableNetworkError(err)) {
        setRetryState({ key: frozenKey, body: frozenBody })
      } else {
        setRetryState(null)
        if (err instanceof StudioApiError && err.code === 'STUDIO_REV_CONFLICT') {
          latestRef.current.onRefresh()
        }
      }
    } finally {
      if (isCurrent()) setSubmitting(false)
      if (inflightRef.current === token) inflightRef.current = null
    }
  }

  const controlsLocked = submitting || Boolean(projectBlock)
  const sourcesTitle =
    mode === 'i2v'
      ? '首尾帧图片'
      : mode === 'layers'
        ? '待拆解图片'
        : mode === 'svg'
          ? '底图与参考图（可选）'
          : '参考图片'
  const sourcesSubtitle =
    mode === 'i2v'
      ? `首帧必填，尾帧可选（已选 ${effectiveSources.length} / ${maxSources}）`
      : mode === 'layers'
        ? `需选 1 张图片（已选 ${effectiveSources.length} / ${maxSources}）`
        : mode === 'svg'
          ? `已选 ${effectiveSources.length} / ${maxSources} 张（可留空，第 1 张为底图）`
          : mode === 'r2v' && isVeoModel(selectedModel?.id ?? '')
            ? `已选 ${effectiveSources.length} / ${maxSources} 张（Veo 最多 3 张）`
            : `已选 ${effectiveSources.length} / ${maxSources} 张（至少 1 张）`

  const submitLabel = submitting
    ? '正在提交…'
    : sourcesBusy
      ? '等待素材处理…'
      : hasMatchingRetry
        ? '重试生成'
        : mode === 'layers'
          ? '拆解 RGBA 图层'
          : mode === 'svg'
            ? '导出分层 SVG'
            : kind === 'image'
              ? '生成图片'
              : '生成视频'

  return (
    <div className="sfc-root" data-testid="studio-flow-composer">
      {topBlocker && (
        <output
          className="sfc-banner"
          data-tone={terminal || browserOfflineBlock ? 'danger' : 'warn'}
        >
          {browserOfflineBlock || providerBlock ? (
            <PlugZap size={16} aria-hidden="true" />
          ) : (
            <CircleAlert size={16} aria-hidden="true" />
          )}
          <span>
            {topBlocker}
            {showProviderBlock && props.contextual && activeProvider?.state === 'offline' &&
              '恢复后点右上角刷新。'}
            {alternative && <span className="sfc-alternative">{alternative}</span>}
          </span>
        </output>
      )}

      <details className="sf-settings" open={!props.contextual}>
        <summary>生成方式 · {modeMetaOf(mode).label} · Google Flow</summary>
        <ModeSelector
          mode={mode}
          disabled={controlsLocked}
          imageReady={imageProvider?.state === 'ready'}
          videoReady={videoProvider?.state === 'ready'}
          onSelect={handleModeChange}
        />
      </details>

      <div className="sfc-section">
        <div className="sfc-section-head">
          <label className="sfc-label" htmlFor={promptId}>
            {mode === 'layers' ? '拆层说明（可选）' : '提示词'}
          </label>
          <span className="sfc-hint tnum" data-tone={promptTooLong ? 'danger' : undefined}>
            {promptTrimmed.length} / {FLOW_PROMPT_MAX}
          </span>
        </div>
        <div className="sfc-prompt-box" data-invalid={promptTooLong || undefined}>
          <textarea
            id={promptId}
            className="text-base md:text-section"
            aria-label="Flow 提示词"
            rows={3}
            disabled={Boolean(projectBlock)}
            readOnly={submitting}
            placeholder={modeMetaOf(mode).placeholder}
            value={prompt}
            onChange={(e) => {
              setPrompt(e.target.value)
              clearFeedback()
            }}
            onKeyDown={(e) => {
              if (
                e.key !== 'Enter' ||
                !(e.metaKey || e.ctrlKey) ||
                e.nativeEvent.isComposing ||
                e.keyCode === 229
              ) {
                return
              }
              e.preventDefault()
              if (!e.repeat) void submit(false)
            }}
          />
          <div className="sfc-prompt-foot">
            <span>
              {promptTooLong
                ? `提示词超出 ${FLOW_PROMPT_MAX} 字上限，请精简后再提交`
                : projectBlock
                  ? '暂不可提交'
                  : topBlocker
                    ? '可继续编辑提示词'
                    : 'Ctrl / Cmd + Enter 发起生成'}
            </span>
          </div>
        </div>
      </div>

      {allowsSources && (
        <div className="sfc-section">
          <div className="sfc-section-head">
            <span className="sfc-label">{sourcesTitle}</span>
            <span className="sfc-hint tnum" data-tone={sourcesTooMany ? 'danger' : undefined}>
              {sourcesSubtitle}
            </span>
          </div>
          <div className="sfc-sources-wrap">
            <StudioFlowSources
              auth={auth}
              view={view}
              sources={sources}
              onChange={handleSourcesChange}
              mode={mode}
              max={maxSources}
              onRefresh={onRefresh}
              onBusyChange={setSourcesBusy}
            />
            {sourcesTooFew && (
              <p className="sfc-policy-note">
                {mode === 'i2v'
                  ? '请先选择或上传首帧图片（尾帧可选）。'
                  : mode === 'layers'
                    ? '请先选择或上传 1 张待拆解图片。'
                    : '请至少选择 1 张参考图。'}
              </p>
            )}
            {sourcesTooMany && (
              <div className="sfc-inline-warn" role="alert">
                <span>
                  当前模式/模型最多支持 {maxSources} 张图，已选 {effectiveSources.length} 张。
                </span>
                <button
                  type="button"
                  className="st-btn st-btn-sm"
                  disabled={controlsLocked || sourcesBusy}
                  onClick={handleTrimSources}
                >
                  保留前 {maxSources} 张
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {mode === 'svg' && (
        <div className="sfc-section">
          <label
            className="sfc-sources-wrap"
            style={{ flexDirection: 'row', alignItems: 'center', fontSize: 'var(--text-meta)', cursor: 'pointer' }}
          >
            <input
              type="checkbox"
              style={{ width: 15, height: 15, accentColor: 'var(--sw-key)', flex: 'none' }}
              checked={embedSvg}
              disabled={controlsLocked}
              onChange={(e) => {
                setEmbedSvg(e.target.checked)
                clearFeedback()
              }}
            />
            <span>内嵌图层到单个 SVG（推荐，离线打开也能显示全部透明图层）</span>
          </label>
        </div>
      )}

      <details className="sf-settings" open={!props.contextual || modelUnavailableForMode || pricingMissing}>
        <summary>
          模型与比例 · {providerBlock ? 'Flow 暂不可用' : selectedModel?.label || selectedModel?.id || '未选择'} · {aspect}
        </summary>
        <ModelSelector
          mode={mode}
          kind={kind}
          models={readyModels}
          selectedModelId={selectedModel?.id ?? ''}
          disabled={controlsLocked}
          onSelect={handleModelChange}
        />
        {modelUnavailableForMode && (
          <output className="sfc-inline-warn">
            <span>{modelId ? '原模型已不可用或不支持此模式，请重新选择模型。' : '当前可用的 Flow 模型不支持此模式，请切换生成方式。'}</span>
          </output>
        )}
        {pricingMissing && (
          <output className="sfc-inline-warn">
            <span>所选模型暂未提供单价，无法校验项目预算。</span>
          </output>
        )}

        <AspectSelector
          kind={kind}
          aspect={aspect}
          disabled={controlsLocked}
          onSelect={(next) => {
            setAspect(next)
            clearFeedback()
          }}
        />
      </details>
      {kind === 'video' && selectedModel && (
        <DurationField
          model={selectedModel}
          durationSec={effectiveDuration ?? durationSpec.defaultSec}
          spec={durationSpec}
          maxCredits={maxCredits}
          disabled={controlsLocked}
          onChange={(sec) => {
            setDurationSec(sec)
            setDurationTouched(true)
            clearFeedback()
          }}
        />
      )}

      <ShotBindingField
        shots={view.shots}
        validSelected={validSelected}
        boundShotId={boundShotId}
        boundShotInvalid={boundShotInvalid}
        disabled={controlsLocked}
        onChange={(nextShotId) => {
          setBoundShotId(nextShotId)
          clearFeedback()
        }}
      />

      <footer className="sfc-footer">
        <div className="sfc-budget-bar tnum">
          <span className="sfc-budget-item" data-over={overBudget || undefined}>
            <Coins size={14} aria-hidden="true" />
            <span>本次上限</span>
            <strong>{maxCredits !== null ? `${formatCredits(maxCredits)} 积分` : '—'}</strong>
          </span>
          <span className="sfc-budget-item" data-over={overBudget || undefined}>
            <span>可用预算</span>
            <strong>{formatCredits(displayAvailable)} 积分</strong>
          </span>
        </div>

        {overBudget && maxCredits !== null && (
          <div className="sfc-inline-warn" role="alert">
            <span>
              本次预计上限 {formatCredits(maxCredits)} 积分，超出项目可用预算{' '}
              {formatCredits(displayAvailable)} 积分，请缩短时长、更换模型或调高预算。
            </span>
          </div>
        )}

        {error && (
          <div className="sfc-error-box" role="alert">
            <div className="sfc-error-head">
              <CircleAlert size={15} aria-hidden="true" />
              <span>{error}</span>
            </div>
            {hasMatchingRetry && (
              <>
                <p className="sfc-retry-note">
                  网络异常未确认结果：点「重试生成」将复用同一请求编号，避免重复计费。
                </p>
                <div className="sfc-error-actions">
                  <button
                    type="button"
                    className="st-btn st-btn-sm"
                    disabled={!canSubmit}
                    onClick={() => void submit(true)}
                  >
                    作为新生成提交
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        <div className="sfc-actions">
          <button
            type="button"
            className="st-btn sfc-submit"
            disabled={!canSubmit}
            onClick={() => void submit(false)}
          >
            {submitting ? (
              <Loader2 size={15} className="sfc-spin" aria-hidden="true" />
            ) : hasMatchingRetry ? (
              <RefreshCw size={15} aria-hidden="true" />
            ) : (
              <Sparkles size={15} aria-hidden="true" />
            )}
            <span>{submitLabel}</span>
          </button>
        </div>
      </footer>
    </div>
  )
}

export function StudioFlowComposer(props: StudioFlowComposerProps) {
  const {
    auth,
    view: { project },
  } = props
  const epoch = useSyncExternalStore(
    auth.subscribeAccessGeneration ?? noSubscription,
    () => auth.snapshot().epoch,
  )
  const [session, setSession] = useState({ auth, generation: 0 })
  if (session.auth !== auth) setSession({ auth, generation: session.generation + 1 })
  const key = `${session.generation}:${project.id}:${epoch}`
  return <FlowComposerInner key={key} {...props} epoch={epoch} />
}
