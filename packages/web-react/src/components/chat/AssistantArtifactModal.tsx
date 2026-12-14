import type {
  AssistantArtifactKind,
  AssistantArtifactPreviewResponse,
} from '@openclaude/protocol/browser'
import { Check, Copy, Download, PenLine } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { ApiError } from '../../lib/api'
import { fetchAssistantArtifactPreview } from '../../lib/assistantMode'
import { formatBytes, nativeDownload, saveBlob } from '../../lib/chat/download'
import type { AuthSession } from '../../lib/types'
import { Markdown } from '../Markdown'
import { Alert } from '../ui/Alert'
import { Button } from '../ui/Button'
import { Modal } from '../ui/Modal'
import { Spinner } from '../ui/Spinner'
import { useToast } from '../ui/Toast'
import { useSignedDownload, useSignedSrc } from './media'

export type AssistantArtifactTarget = {
  path: string
  name?: string
  kind?: AssistantArtifactKind
  previewUrl?: string
}

export type AssistantArtifactModalProps = {
  artifact: AssistantArtifactTarget | null
  auth: AuthSession | null
  onClose: () => void
  onContinueWithArtifact?: (draft: string) => void
}

function basenameFromPath(rawPath?: string): string {
  if (!rawPath) return ''
  const clean = rawPath.replace(/[\\/]+$/, '')
  const idx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  return idx >= 0 ? clean.slice(idx + 1) : clean
}

function isMarkdownArtifact(kind?: AssistantArtifactKind, name?: string): boolean {
  if (kind === 'markdown') return true
  return Boolean(name && /\.(?:md|markdown|mdx)$/i.test(name))
}

function isImageArtifact(kind?: AssistantArtifactKind, name?: string, path?: string): boolean {
  if (kind === 'image') return true
  const candidate = name || path || ''
  return /\.(?:png|jpe?g|gif|webp|avif|svg)$/i.test(candidate)
}

function isNotPreviewableError(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false
  return err.status === 415 || err.code === 'ARTIFACT_NOT_PREVIEWABLE'
}

export function AssistantArtifactModal({
  artifact,
  auth,
  onClose,
  onContinueWithArtifact,
}: AssistantArtifactModalProps) {
  const toast = useToast()
  const [data, setData] = useState<AssistantArtifactPreviewResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notPreviewable, setNotPreviewable] = useState(false)
  const [copied, setCopied] = useState(false)
  const [reloadNonce, setReloadNonce] = useState(0)
  const copyTimerRef = useRef<number | undefined>(undefined)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current)
    }
  }, [])

  const artifactPath = artifact?.path?.trim() ?? ''
  const isContainerPath = artifactPath.startsWith('/')
  const isImageTarget = Boolean(artifact && isImageArtifact(artifact.kind, artifact.name, artifactPath))
  const displayTitle =
    data?.name?.trim() || artifact?.name?.trim() || basenameFromPath(artifactPath) || '交付物预览'
  const signedPath = artifact && isContainerPath ? artifactPath : null
  const { url: signedUrl, onError: onSignedImgError } = useSignedSrc(signedPath)
  const { state: signedDownloadState, start: startSignedDownload } = useSignedDownload(
    signedPath,
    displayTitle,
  )
  const epoch = auth?.snapshot().epoch

  useEffect(() => {
    void reloadNonce
    setCopied(false)
    setNotPreviewable(false)
    if (!artifact || !artifactPath || isImageTarget) {
      setData(null)
      setLoading(false)
      setError(null)
      return
    }
    if (!auth) {
      setData(null)
      setLoading(false)
      setError('当前未连接账号，暂时无法读取文件预览。')
      return
    }
    let cancelled = false
    setLoading(true)
    setError(null)
    setData(null)
    void fetchAssistantArtifactPreview(auth, artifactPath)
      .then((res) => {
        if (cancelled || auth.snapshot().epoch !== epoch) return
        if (!res.ok) {
          setError('暂时无法读取该文件内容。')
          setLoading(false)
          return
        }
        setData(res)
        setLoading(false)
      })
      .catch((err: unknown) => {
        if (cancelled || auth.snapshot().epoch !== epoch) return
        if (isNotPreviewableError(err)) {
          setNotPreviewable(true)
          setError(null)
          setLoading(false)
          return
        }
        setError('读取文件内容失败，请检查网络或稍后重试。')
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [artifact, artifactPath, auth, epoch, isImageTarget, reloadNonce])

  const sizeLabel = data ? formatBytes(data.byteLength) : ''
  const hasCopyableText = Boolean(data && data.kind !== 'image' && typeof data.content === 'string')
  const resolvedImageUrl =
    artifact?.previewUrl ||
    signedUrl ||
    (data?.kind === 'image' && data.content.startsWith('data:image/') ? data.content : null)
  const isDownloading = signedDownloadState.phase === 'downloading'
  const canDownload = Boolean(
    (data && !data.truncated) || artifact?.previewUrl || signedUrl || isContainerPath,
  )

  const handleCopy = async () => {
    if (!data || !hasCopyableText) return
    try {
      await navigator.clipboard.writeText(data.content)
      setCopied(true)
      toast('已复制到剪贴板', 'success')
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1_600)
    } catch {
      toast('复制失败，请手动选中复制', 'error')
    }
  }

  const handleDownload = () => {
    if (data && !data.truncated) {
      const mime = data.contentType || 'text/plain;charset=utf-8'
      saveBlob(new Blob([data.content], { type: mime }), data.name || displayTitle)
      return
    }
    if (isContainerPath && signedUrl) {
      void startSignedDownload()
      return
    }
    if (artifact?.previewUrl) {
      nativeDownload(artifact.previewUrl, displayTitle)
      return
    }
    if (isContainerPath) {
      toast('完整文件链接准备中，请稍后重试', 'info')
    }
  }

  const headerActions = (
    <div className="flex items-center gap-1">
      <Button
        data-product-control
        data-testid="assistant-artifact-copy"
        variant="ghost"
        size="sm"
        aria-label="复制"
        disabled={!hasCopyableText || loading}
        className="gap-1 px-2 text-meta text-muted hover:text-fg"
        onClick={() => void handleCopy()}
      >
        {copied ? <Check aria-hidden size={14} className="text-success" /> : <Copy aria-hidden size={14} />}
        <span className="hidden sm:inline">{copied ? '已复制' : '复制'}</span>
      </Button>
      <Button
        data-product-control
        data-testid="assistant-artifact-download"
        variant="ghost"
        size="sm"
        aria-label="下载"
        disabled={!canDownload || loading || isDownloading}
        className="gap-1 px-2 text-meta text-muted hover:text-fg"
        onClick={handleDownload}
      >
        <Download aria-hidden size={14} />
        <span className="hidden sm:inline">{isDownloading ? '下载中…' : '下载'}</span>
      </Button>
    </div>
  )

  const continueDraft = artifactPath
    ? `请基于「${displayTitle}」（${artifactPath}）继续修改：`
    : `请基于「${displayTitle}」继续修改：`

  const footer = onContinueWithArtifact ? (
    <Button
      data-product-control
      data-testid="assistant-artifact-continue"
      variant="primary"
      size="sm"
      className="gap-1.5"
      onClick={() => {
        onContinueWithArtifact(continueDraft)
        onClose()
      }}
    >
      <PenLine aria-hidden size={14} />
      基于这份产出继续修改
    </Button>
  ) : undefined

  const showDirectDownloadCard =
    !loading &&
    !error &&
    !data &&
    !(isImageTarget && resolvedImageUrl) &&
    Boolean(notPreviewable || artifact?.previewUrl || isImageTarget)

  return (
    <Modal
      open={Boolean(artifact)}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose()
      }}
      size="lg"
      mobile="sheet"
      title={displayTitle}
      description={sizeLabel ? `文件大小 ${sizeLabel}` : undefined}
      headerActions={headerActions}
      footer={footer}
    >
      <div data-testid="assistant-artifact-modal-body" className="min-w-0 space-y-3">
        {loading && (
          <div
            data-testid="assistant-artifact-loading"
            className="flex min-h-32 flex-col items-center justify-center gap-2 text-meta text-muted"
          >
            <Spinner size={18} />
            <span>正在加载文件内容…</span>
          </div>
        )}

        {!loading && error && (
          <Alert
            tone="danger"
            density="compact"
            title="暂时无法加载这份文件"
            action={
              <Button
                data-product-control
                size="sm"
                variant="secondary"
                onClick={() => setReloadNonce((n) => n + 1)}
              >
                重试
              </Button>
            }
          >
            {error}
          </Alert>
        )}

        {!loading && !error && isImageTarget && resolvedImageUrl && (
          <div data-testid="assistant-artifact-image" className="flex justify-center">
            <img
              src={resolvedImageUrl}
              alt={displayTitle}
              onError={onSignedImgError}
              className="max-h-[60dvh] max-w-full rounded-xl object-contain"
            />
          </div>
        )}

        {showDirectDownloadCard && (
          <Alert
            data-testid="assistant-artifact-direct-download"
            tone="info"
            density="compact"
            live="off"
            title="此文件支持直接下载查看"
            action={
              <Button
                data-product-control
                size="sm"
                variant="secondary"
                disabled={isDownloading}
                onClick={handleDownload}
              >
                {isDownloading ? '下载中…' : '下载文件'}
              </Button>
            }
          >
            点击下载即可保存到本地查看完整内容。
          </Alert>
        )}

        {!loading && !error && data && (
          <>
            {data.truncated && (
              <Alert
                data-testid="assistant-artifact-truncated"
                tone="info"
                density="compact"
                live="off"
                title="当前仅预览前部分内容"
              >
                文件较大{sizeLabel ? `（${sizeLabel}）` : ''}，如需完整内容请点击右上角下载。
              </Alert>
            )}

            {isMarkdownArtifact(data.kind, data.name) ? (
              <div
                data-testid="assistant-artifact-markdown"
                className="min-w-0 text-body text-fg [overflow-wrap:anywhere]"
              >
                <Markdown readOnly autoDetectCode={false}>
                  {data.content}
                </Markdown>
              </div>
            ) : resolvedImageUrl && data.kind === 'image' ? (
              <div data-testid="assistant-artifact-image" className="flex justify-center">
                <img
                  src={resolvedImageUrl}
                  alt={displayTitle}
                  onError={onSignedImgError}
                  className="max-h-[60dvh] max-w-full rounded-xl object-contain"
                />
              </div>
            ) : (
              <pre
                data-testid="assistant-artifact-code"
                className="oc-surface-recessed overflow-x-auto whitespace-pre-wrap break-words rounded-xl p-3.5 font-mono text-meta leading-relaxed text-fg"
              >
                <code>{data.content}</code>
              </pre>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}
