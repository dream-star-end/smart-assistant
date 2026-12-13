import { Check, Download } from 'lucide-react'
import { useState } from 'react'
import { SHOWCASE_IFRAME_SANDBOX } from '../../lib/tutorialStudio'
import { cn } from '../../lib/utils'
import { StatusPill } from '../ui/StatusPill'
import type { Artifact } from './demoScripts'

type IframeArtifact = Extract<Artifact, { kind: 'iframe' }>
type GalleryArtifact = Extract<Artifact, { kind: 'gallery' }>

/**
 * 右 65% 可交互真成品舞台：
 * - iframe 模式：直接嵌入仓内真实 WebGL / 物理数值仿真 / 公开数据实算看板，加载完成前以封面图平滑过渡避免黑屏闪烁；
 * - gallery 模式：多视口实机画廊检视器，支持顶部切换钮与底部 3 张缩略预览卡联动检视双端实机画面。
 */
export function ArtifactPreview({ artifact }: { artifact: Artifact }) {
  if (artifact.kind === 'iframe') {
    return <IframeStage key={artifact.src} artifact={artifact} />
  }
  return <GalleryStage key={artifact.title} artifact={artifact} />
}

function IframeStage({ artifact }: { artifact: IframeArtifact }) {
  const [loaded, setLoaded] = useState(false)
  const [coverFailed, setCoverFailed] = useState(false)

  return (
    <div className="flex h-full min-h-0 flex-col bg-code">
      {/* 舞台检视器顶栏：实时交互提示 + 全屏外链 / 源码数据下载 */}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-border bg-sidebar/85 px-3.5 py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <StatusPill tone="done" decorative />
          <span className="min-w-0 text-caption leading-snug text-muted">
            {artifact.interactionHint}
          </span>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-3 text-caption font-medium">
          <a
            href={artifact.primaryLink.href}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-accent outline-none transition-opacity hover:opacity-85 focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
          >
            {artifact.primaryLink.label}
          </a>
          <a
            href={artifact.secondaryLink.href}
            {...(artifact.secondaryLink.download
              ? { download: '' }
              : { target: '_blank', rel: 'noopener noreferrer' })}
            className="inline-flex items-center gap-1 text-muted outline-none transition-colors hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11"
          >
            {artifact.secondaryLink.download && <Download size={12} aria-hidden="true" />}
            {artifact.secondaryLink.label}
          </a>
        </div>
      </div>

      {/* 沉浸式无边框交互画布：默认沿用 SHOWCASE_IFRAME_SANDBOX，支持场景按需传入自定义 sandbox（仍严禁 allow-same-origin 或 allow-top-navigation） */}
      <div className="relative min-h-0 flex-1 overflow-hidden bg-code">
        <iframe
          title={artifact.title}
          src={artifact.src}
          sandbox={artifact.sandbox ?? SHOWCASE_IFRAME_SANDBOX}
          referrerPolicy="no-referrer"
          onLoad={() => setLoaded(true)}
          className="h-full w-full border-0 bg-code sm:h-[138.889%] sm:w-[138.889%] sm:origin-top-left sm:scale-[0.72]"
        />
        {artifact.coverSrc && !coverFailed && (
          <img
            src={artifact.coverSrc}
            alt=""
            aria-hidden="true"
            loading="eager"
            decoding="async"
            onError={() => setCoverFailed(true)}
            className={cn(
              'pointer-events-none absolute inset-0 h-full w-full object-cover object-center transition-opacity duration-300',
              loaded ? 'opacity-0' : 'opacity-100',
            )}
          />
        )}
      </div>
    </div>
  )
}

function GalleryStage({ artifact }: { artifact: GalleryArtifact }) {
  const [activeIdx, setActiveIdx] = useState(0)
  const current = artifact.images[activeIdx] ?? artifact.images[0]

  return (
    <div className="flex h-full min-h-0 flex-col bg-code">
      {/* 顶部多视口实机画面切换栏 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-sidebar/85 px-3.5 py-2">
        <span className="inline-flex items-center gap-2 text-caption font-semibold text-fg">
          <StatusPill tone="done" decorative />
          {artifact.title}
        </span>
        <fieldset
          className="m-0 flex flex-wrap items-center gap-1.5 border-0 p-0"
          aria-label="实机视口切换"
        >
          {artifact.images.map((image, i) => {
            const isActive = i === activeIdx
            return (
              <button
                key={image.src}
                type="button"
                aria-pressed={isActive}
                onClick={() => setActiveIdx(i)}
                className={cn(
                  'inline-flex items-center rounded-full border px-2.5 py-1 text-micro font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11',
                  isActive
                    ? 'border-accent bg-accent-soft text-accent'
                    : 'border-border bg-surface text-muted hover:border-border-strong hover:text-fg',
                )}
              >
                {image.label}
              </button>
            )
          })}
        </fieldset>
      </div>

      {/* 主舞台高清实机画面（严守红线：图片不包裹在 <a> 中、不添加 tabindex） */}
      <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-code p-3 sm:p-4">
        <figure className="relative flex h-full w-full items-center justify-center overflow-hidden rounded-xl border border-border bg-bg/60 p-2">
          <img
            src={current.src}
            alt={current.alt}
            width={current.width}
            height={current.height}
            loading={current.priority ? 'eager' : 'lazy'}
            fetchPriority={current.priority ? 'high' : 'auto'}
            decoding="async"
            className="max-h-full max-w-full object-contain"
          />
          <figcaption className="pointer-events-none absolute bottom-2.5 left-2.5 inline-flex items-center gap-1.5 rounded-full border border-border bg-surface/90 px-2.5 py-1 text-micro font-medium text-fg backdrop-blur-sm">
            <span>{current.label}</span>
            <span className="text-faint">
              · {current.width}×{current.height}
            </span>
          </figcaption>
        </figure>
      </div>

      {/* 底部 3 张缩略预览卡 */}
      <div className="shrink-0 border-t border-border bg-sidebar/70 px-3.5 py-2.5">
        <div className="grid grid-cols-3 gap-2">
          {artifact.images.map((image, i) => {
            const isActive = i === activeIdx
            return (
              <button
                key={image.src}
                type="button"
                aria-pressed={isActive}
                aria-label={`缩略预览：${image.label}`}
                onClick={() => setActiveIdx(i)}
                className={cn(
                  'flex min-w-0 items-center gap-2 rounded-lg border p-1.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11',
                  isActive
                    ? 'border-accent bg-accent-soft/60 text-fg'
                    : 'border-border bg-surface/75 text-muted hover:border-border-strong hover:text-fg',
                )}
              >
                <span className="h-9 w-12 shrink-0 overflow-hidden rounded-sm border border-border bg-code sm:w-14">
                  <img
                    src={image.src}
                    alt=""
                    aria-hidden="true"
                    width={image.width}
                    height={image.height}
                    loading="lazy"
                    decoding="async"
                    className="h-full w-full object-cover object-center"
                  />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-micro font-semibold">
                    {image.shortLabel}
                  </span>
                  <span className="hidden truncate text-micro text-faint sm:block">
                    {image.viewport}
                  </span>
                </span>
              </button>
            )
          })}
        </div>
        <p className="mt-2 flex items-center gap-1.5 text-micro font-medium text-accent">
          <Check size={11} className="shrink-0" aria-hidden="true" />
          {artifact.note}
        </p>
      </div>
    </div>
  )
}
