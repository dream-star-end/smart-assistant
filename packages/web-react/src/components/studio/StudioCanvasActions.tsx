import {
  AudioLines,
  Captions,
  Clapperboard,
  FileText,
  Film,
  Images,
  Mic,
  Music,
  Play,
  ScanLine,
  Settings2,
  Sparkles,
  StickyNote,
  Upload,
  WandSparkles,
  X,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import type { Tool } from '../../lib/studio/creative'
import { type FlowDraft, flowProviderKind } from '../../lib/studio/flow'
import type { ShotCardModel } from '../../lib/studio/model'
import { cardWidth, type Camera, type Point, type Size } from './StudioCanvasLayout'
import type { CanvasMedia } from './StudioCanvasMedia'
import type { FlowOpen } from './StudioFlow'

type Open = Omit<FlowOpen, 'seq'>
export interface CanvasTools {
  flow?: (request: Open) => void
  visual?: boolean
  creative?: boolean
  audioOnly?: boolean
  inspect?: (item: CanvasMedia) => void
  upload?: () => void
  note?: () => void
  blocked?: boolean
}
export type CanvasTool = 'image' | 'brief' | 'voice' | 'music' | 'director'
type Props = CanvasTools & {
  onTool: (tool: CanvasTool) => void
  onOpenShot: (id: string) => void
  onSelect: (ids: string[]) => void
  size: Size
  camera: Camera
  at?: Point
  menu: Point | null
  close: () => void
  selected: string[]
  cards: ShotCardModel[]
  media: CanvasMedia[]
}

function resolveSelection(cards: ShotCardModel[], media: CanvasMedia[], selected: string[]) {
  const sources: FlowDraft['sources'] = []
  const shot = selected.length ? cards.find((c) => c.shot.id === selected[0]) : undefined
  const item = selected.length === 1 ? media.find((m) => m.key === selected[0]) : undefined
  if (selected.length <= 1) {
    if (item?.kind === 'image' && item.sha) sources.push({ assetId: item.resource })
    else if (shot?.frame?.blobSha) sources.push({ takeId: shot.frame.id })
    return { shot, item, sources }
  }
  // Resolve each input once, then follow selection order (not canvas or library order).
  const refs = new Map<string, FlowDraft['sources'][number]>()
  for (const { shot, frame } of cards) {
    if (frame?.blobSha) refs.set(shot.id, { takeId: frame.id })
  }
  for (const m of media) {
    if (m.kind === 'image' && m.sha) refs.set(m.key, { assetId: m.resource })
  }
  for (const id of selected) {
    const source = refs.get(id)
    if (source) sources.push(source)
  }
  return { shot, item, sources }
}

export function StudioCanvasActions(props: Props) {
  const { flow, creative, menu, selected, cards, media, onTool, at, size, camera, close, inspect } =
    props
  const [audio, setAudio] = useState(false)
  const visual = !!flow && props.visual !== false
  const { shot, item, sources } = useMemo(
    () => resolveSelection(cards, media, selected),
    [cards, media, selected],
  )
  const single = selected.length === 1
  const targetShotId = single ? (shot?.shot.id ?? item?.shot) : undefined
  function generate(mode: FlowDraft['mode']) {
    close()
    flow?.({
      draft: { mode, sources: mode === 't2i' || mode === 't2v' ? [] : sources, targetShotId },
    })
  }
  function sound(kind: Tool) {
    close()
    flow?.({
      tools: {
        kind,
        prompt: item?.kind === 'note' ? (item.text ?? '') : '',
        sourceId:
          kind === 'upscale'
            ? (item?.take?.id ?? shot?.shown?.id)
            : kind === 'captions'
              ? item?.resource
              : undefined,
      },
    })
  }
  function tool(t: CanvasTool) {
    close()
    onTool(t)
  }
  const audioActions = (
    <>
      <button type="button" onClick={() => sound('voice')}>
        <Mic />
        配音
      </button>
      <button type="button" onClick={() => sound('music')}>
        <Music />
        音乐
      </button>
      {props.audioOnly ? (
        <button type="button" onClick={() => sound('dialogue')}>
          <AudioLines />
          双人对白
        </button>
      ) : (
        <>
          <button type="button" onClick={() => sound('ambient')}>
            <AudioLines />
            环境音
          </button>
          <button type="button" onClick={() => sound('sfx')}>
            <WandSparkles />
            音效
          </button>
        </>
      )}
    </>
  )
  if (menu) {
    const height = Math.max(1, Math.min(size.height - 20, creative ? 388 : 310))
    return (
      <div
        className="sc-add oc-surface-popover"
        role="group"
        aria-label="添加到画布"
        style={{
          left: Math.max(8, Math.min(size.width - 282, menu.x)),
          top: Math.max(8, Math.min(size.height - height - 10, menu.y)),
          maxHeight: height,
        }}
      >
        <div className="sc-add-head">
          <strong>添加到画布</strong>
          <button type="button" aria-label="关闭添加" onClick={close}>
            <X />
          </button>
        </div>
        {props.upload && (
          <button
            type="button"
            onClick={() => {
              close()
              props.upload?.()
            }}
          >
            <Upload />
            上传素材
          </button>
        )}
        {props.note && (
          <button
            type="button"
            onClick={() => {
              close()
              props.note?.()
            }}
          >
            <StickyNote />
            文字便签
          </button>
        )}
        {visual && (
          <>
            <button type="button" onClick={() => generate('t2i')}>
              <Images />
              生成图片
            </button>
            <button type="button" onClick={() => generate('t2v')}>
              <Film />
              生成视频
            </button>
          </>
        )}
        {creative && audioActions}
        <details className="sc-advanced">
          <summary>项目与素材库</summary>
          <div>
            <button type="button" onClick={() => tool('brief')}>
              <FileText />
              项目需求
            </button>
            <button type="button" onClick={() => tool('image')}>
              <Images />
              画面设定
            </button>
            <button type="button" onClick={() => tool('voice')}>
              <Mic />
              {creative ? '音色库' : '配音'}
            </button>
            <button type="button" onClick={() => tool('music')}>
              <Music />
              {creative ? '配乐库' : '音乐'}
            </button>
            <button type="button" onClick={() => tool('director')}>
              <Sparkles />
              导演
            </button>
          </div>
        </details>
      </div>
    )
  }
  if (!at || !selected.length || props.blocked) return null
  const x = camera.x + (at.x + cardWidth / 2) * camera.k
  const y = camera.y + at.y * camera.k
  const width = Math.max(1, Math.min(size.width - 16, single ? 438 : 350))
  const top = y > 110 ? y - 54 : Math.min(size.height - 118, Math.max(58, y + 220 * camera.k + 8))
  const center = Math.max(8 + width / 2, Math.min(size.width - width / 2 - 8, x))
  const video = flowProviderKind(shot?.shown?.provider) === 'video' || flowProviderKind(item?.take?.provider) === 'video'
  return (
    <div
      className="sc-context oc-surface-popover"
      role="group"
      aria-label="所选元素操作"
      style={{
        width: 'max-content',
        maxWidth: width,
        left: center,
        transform: 'translateX(-50%)',
        top: Math.max(4, Math.min(size.height - 62, top)),
      }}
    >
      {audio ? (
        <>
          <button type="button" onClick={() => setAudio(false)}>
            返回
          </button>
          {audioActions}
        </>
      ) : (
        <>
          <button className="sc-ask" type="button" onClick={() => tool('director')}>
            <Sparkles />
            交给导演{!single ? ' · ' + selected.length : ''}
          </button>
          {single && shot && (
            <button type="button" onClick={() => props.onOpenShot(shot.shot.id)}>
              <Clapperboard />
              审阅
            </button>
          )}
          {item && (
            <button type="button" onClick={() => inspect?.(item)}>
              <Play />
              {item.kind === 'note'
                ? '编辑'
                : item.origin === 'flow' || item.origin === 'creative'
                  ? '查看与采用'
                  : '查看'}
            </button>
          )}
          {visual && sources.length > 0 && (
            <>
              <button type="button" onClick={() => generate(sources.length > 1 ? 'r2v' : 'i2v')}>
                <Film />
                {sources.length > 1 ? '参考生视频' : '图生视频'}
              </button>
              <button type="button" onClick={() => generate('i2i')}>
                <WandSparkles />
                改图
              </button>
            </>
          )}
          {visual && single && shot && !sources.length && (
            <button type="button" onClick={() => generate('t2i')}>
              <Images />
              生成图片
            </button>
          )}
          {creative && !props.audioOnly && video && (
            <button type="button" onClick={() => sound('upscale')}>
              <ScanLine />
              超分
            </button>
          )}
          {creative && !props.audioOnly && item?.kind === 'audio' && (
            <button type="button" onClick={() => sound('captions')}>
              <Captions />
              转字幕
            </button>
          )}
          {creative && (
            <button type="button" onClick={() => setAudio(true)}>
              <AudioLines />
              声音
            </button>
          )}
          {!creative && single && shot && (
            <button type="button" onClick={() => tool('voice')}>
              <Settings2 />
              配音
            </button>
          )}
          {!single && (
            <button type="button" aria-label="取消选择" onClick={() => props.onSelect([])}>
              <X />
            </button>
          )}
        </>
      )}
    </div>
  )
}
