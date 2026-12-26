import { fetchWithExecutionGuard } from '../../lib/api/browserTransport'
import { Download, Eye, EyeOff, Grid2X2, Layers, Loader2, Package } from 'lucide-react'
import { type CSSProperties, useEffect, useMemo, useState } from 'react'

import { blobTicketUrl, useBlobUrl } from '../../hooks/useBlobUrl'
import type { FlowOutputFile } from '../../lib/studio/flow'
import type { AuthSession } from '../../lib/types'

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

/** Build an uncompressed (store-method) ZIP Blob in pure TypeScript with zero dependencies. */
export function buildStoredZip(entries: ReadonlyArray<{ name: string; bytes: Uint8Array }>): Blob {
  const enc = new TextEncoder()
  const localParts: Uint8Array[] = []
  const centralParts: Uint8Array[] = []
  let offset = 0

  for (const entry of entries) {
    const safeName = entry.name.replace(/[\\/]+/g, '_').replace(/^\.+/, '') || 'file.bin'
    const nameBytes = enc.encode(safeName)
    const data = entry.bytes
    const crc = crc32(data)

    const local = new Uint8Array(30 + nameBytes.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, 0x0800, true) // UTF-8 filename flag
    lv.setUint16(8, 0, true) // store (uncompressed)
    lv.setUint16(10, 0, true)
    lv.setUint16(12, 0, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, data.length, true)
    lv.setUint32(22, data.length, true)
    lv.setUint16(26, nameBytes.length, true)
    lv.setUint16(28, 0, true)
    local.set(nameBytes, 30)
    localParts.push(local, data)

    const central = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(central.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, 0x0800, true)
    cv.setUint16(10, 0, true)
    cv.setUint16(12, 0, true)
    cv.setUint16(14, 0, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, data.length, true)
    cv.setUint32(24, data.length, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint16(30, 0, true)
    cv.setUint16(32, 0, true)
    cv.setUint16(34, 0, true)
    cv.setUint16(36, 0, true)
    cv.setUint32(38, 0, true)
    cv.setUint32(42, offset, true)
    central.set(nameBytes, 46)
    centralParts.push(central)

    offset += local.length + data.length
  }

  const centralSize = centralParts.reduce((sum, p) => sum + p.length, 0)
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(4, 0, true)
  ev.setUint16(6, 0, true)
  ev.setUint16(8, entries.length, true)
  ev.setUint16(10, entries.length, true)
  ev.setUint32(12, centralSize, true)
  ev.setUint32(16, offset, true)
  ev.setUint16(20, 0, true)

  const blobParts: BlobPart[] = [
    ...localParts.map((u) => new Uint8Array(u)),
    ...centralParts.map((u) => new Uint8Array(u)),
    new Uint8Array(eocd),
  ]
  return new Blob(blobParts, { type: 'application/zip' })
}

function outputExt(mime: string): string {
  const m = mime.toLowerCase()
  if (m === 'image/svg+xml') return 'svg'
  if (m === 'image/jpeg' || m === 'image/jpg') return 'jpg'
  if (m === 'image/webp') return 'webp'
  return 'png'
}

export function outputFileName(file: FlowOutputFile, prefix: string): string {
  if (file.name && /^[A-Za-z0-9._-]+$/.test(file.name)) return file.name
  const ext = outputExt(file.mime)
  if (ext === 'svg') return `${prefix}.svg`
  const n = file.layerIndex ?? file.idx
  return `${prefix}-layer-${String(n).padStart(2, '0')}.${ext}`
}

export function outputLabel(file: FlowOutputFile): string {
  if (file.mime === 'image/svg+xml') return '分层 SVG'
  const idx = file.layerIndex ?? file.idx
  if (idx === 0) return '图层 0（背景）'
  return `图层 ${idx}`
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

/**
 * Resolve a safe preview URL for Flow media.
 * SVG files are fetched into an isolated `blob:` object URL and always rendered via `<img src="blob:...">`,
 * never injected into the DOM with dangerouslySetInnerHTML.
 */
export function useSafeFlowMediaUrl(
  auth: AuthSession,
  sha: string | null | undefined,
  mime: string | undefined,
): string | null {
  const isSvg = mime?.toLowerCase() === 'image/svg+xml'
  const ticketUrl = useBlobUrl(auth, sha)
  const [svgBlob, setSvgBlob] = useState<{ url: string; objectUrl: string } | null>(null)

  useEffect(() => {
    if (!isSvg || !ticketUrl) {
      setSvgBlob(null)
      return
    }
    let active = true
    let created: string | null = null
    const ctrl = new AbortController()
    void fetchWithExecutionGuard(ticketUrl, { signal: ctrl.signal })
      .then((res) => (res.ok ? res.arrayBuffer() : Promise.reject(new Error('fetch failed'))))
      .then((buf) => {
        if (!active) return
        created = URL.createObjectURL(new Blob([buf], { type: 'image/svg+xml' }))
        setSvgBlob({ url: ticketUrl, objectUrl: created })
      })
      .catch(() => {
        if (active) setSvgBlob(null)
      })
    return () => {
      active = false
      ctrl.abort()
      if (created) URL.revokeObjectURL(created)
    }
  }, [isSvg, ticketUrl])

  if (!isSvg) return ticketUrl
  return svgBlob && svgBlob.url === ticketUrl ? svgBlob.objectUrl : null
}

const CHECKER_STYLE: CSSProperties = {
  backgroundImage:
    'conic-gradient(color-mix(in oklch,var(--fg) 8%,var(--surface)) 90deg,var(--surface) 90deg 180deg,color-mix(in oklch,var(--fg) 8%,var(--surface)) 180deg 270deg,var(--surface) 270deg)',
  backgroundSize: '14px 14px',
}

function LayerGridCard({
  auth,
  file,
  prefix,
}: {
  auth: AuthSession
  file: FlowOutputFile
  prefix: string
}) {
  const url = useSafeFlowMediaUrl(auth, file.sha, file.mime)
  const isSvg = file.mime === 'image/svg+xml'
  const fileName = outputFileName(file, prefix)

  return (
    <div className="sfl-card" style={{ borderRadius: 10 }}>
      <div
        className="sfl-layer-thumb-box"
        style={{
          ...CHECKER_STYLE,
          position: 'relative',
          aspectRatio: '4 / 3',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          overflow: 'hidden',
        }}
      >
        {url ? (
          <img
            style={{ width: '100%', height: '100%', objectFit: 'contain', display: 'block' }}
            src={url}
            alt={file.name || outputLabel(file)}
            loading="lazy"
            decoding="async"
          />
        ) : (
          <Loader2 size={16} className="st-spin" />
        )}
        <span
          style={{
            position: 'absolute',
            top: 6,
            left: 6,
            padding: '1px 6px',
            borderRadius: 999,
            fontSize: 10,
            fontWeight: 700,
            background: 'color-mix(in oklch,var(--bg) 78%,transparent)',
            color: 'var(--fg)',
            border: '1px solid var(--border)',
          }}
        >
          {isSvg ? 'SVG' : 'RGBA'}
        </span>
      </div>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 6,
          padding: '6px 8px',
          borderTop: '1px solid var(--border)',
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
          <strong
            style={{
              fontSize: 'var(--text-caption)',
              fontWeight: 600,
              color: 'var(--fg)',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            }}
          >
            {outputLabel(file)}
          </strong>
          <small
            style={{
              fontSize: 11,
              color: 'var(--muted)',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            }}
          >
            {file.name || formatBytes(file.bytes)}
          </small>
        </div>
        {url && (
          <a
            className="st-btn st-btn-sm"
            href={url}
            download={fileName}
            aria-label={`下载 ${outputLabel(file)}`}
          >
            <Download size={13} />
          </a>
        )}
      </div>
    </div>
  )
}

function OverlayLayerImage({
  auth,
  file,
  visible,
}: {
  auth: AuthSession
  file: FlowOutputFile
  visible: boolean
}) {
  const url = useSafeFlowMediaUrl(auth, file.sha, file.mime)
  if (!url || !visible) return null
  return (
    <img
      style={{
        position: 'absolute',
        inset: 0,
        width: '100%',
        height: '100%',
        objectFit: 'contain',
        pointerEvents: 'none',
      }}
      src={url}
      alt={file.name || outputLabel(file)}
      decoding="async"
    />
  )
}

export function FlowLayersInspector({
  auth,
  outputs,
  bundlePrefix,
}: {
  auth: AuthSession
  outputs: readonly FlowOutputFile[]
  bundlePrefix: string
}) {
  const [viewMode, setViewMode] = useState<'grid' | 'overlay'>('grid')
  const [hidden, setHidden] = useState<ReadonlySet<number>>(() => new Set())
  const [zipping, setZipping] = useState(false)
  const [zipError, setZipError] = useState<string | null>(null)

  const rasterLayers = useMemo(
    () => outputs.filter((o) => o.mime !== 'image/svg+xml'),
    [outputs],
  )
  const overlayCandidates = rasterLayers.length > 0 ? rasterLayers : outputs

  const toggleLayer = (idx: number) => {
    setHidden((prev) => {
      const next = new Set(prev)
      if (next.has(idx)) next.delete(idx)
      else next.add(idx)
      return next
    })
  }

  const downloadBundle = async () => {
    if (zipping || outputs.length === 0) return
    setZipping(true)
    setZipError(null)
    try {
      const fetched = await Promise.all(
        outputs.map(async (file) => {
          const url = await blobTicketUrl(auth, file.sha)
          const resp = await fetchWithExecutionGuard(url)
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
          return { file, bytes: new Uint8Array(await resp.arrayBuffer()) }
        }),
      )
      const usedNames = new Set<string>()
      const entries: Array<{ name: string; bytes: Uint8Array }> = []
      for (const { file, bytes } of fetched) {
        let name = outputFileName(file, bundlePrefix)
        if (usedNames.has(name)) {
          name = `${file.idx + 1}-${name}`
        }
        usedNames.add(name)
        entries.push({ name, bytes })
      }
      const zipBlob = buildStoredZip(entries)
      const zipUrl = URL.createObjectURL(zipBlob)
      const anchor = document.createElement('a')
      anchor.href = zipUrl
      anchor.download = `${bundlePrefix}-layers.zip`
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      window.setTimeout(() => URL.revokeObjectURL(zipUrl), 5000)
    } catch {
      setZipError('打包下载失败，请逐层下载或稍后重试。')
    } finally {
      setZipping(false)
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }} data-testid="flow-layers-inspector">
      <div className="sfl-toolbar">
        <div className="sfl-filter" role="group" aria-label="图层预览方式">
          <button
            type="button"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
            aria-pressed={viewMode === 'grid'}
            onClick={() => setViewMode('grid')}
          >
            <Grid2X2 size={13} />
            网格 ({outputs.length})
          </button>
          <button
            type="button"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
            aria-pressed={viewMode === 'overlay'}
            onClick={() => setViewMode('overlay')}
          >
            <Layers size={13} />
            叠加预览
          </button>
        </div>
        <button
          type="button"
          className="st-btn st-btn-sm st-btn-primary"
          disabled={zipping}
          onClick={() => void downloadBundle()}
        >
          {zipping ? <Loader2 size={14} className="st-spin" /> : <Package size={14} />}
          {zipping ? '正在打包…' : '打包下载 (.zip)'}
        </button>
      </div>

      {zipError && (
        <p className="sfl-error" role="alert">
          {zipError}
        </p>
      )}

      {viewMode === 'grid' ? (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill,minmax(148px,1fr))',
            gap: 10,
            maxHeight: '56dvh',
            overflow: 'auto',
            padding: 2,
          }}
        >
          {outputs.map((file) => (
            <LayerGridCard key={`${file.idx}:${file.sha}`} auth={auth} file={file} prefix={bundlePrefix} />
          ))}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div
            style={{
              ...CHECKER_STYLE,
              position: 'relative',
              width: '100%',
              minHeight: 240,
              maxHeight: '52dvh',
              aspectRatio: '16 / 10',
              borderRadius: 12,
              border: '1px solid var(--border)',
              overflow: 'hidden',
            }}
            aria-label="多图层叠加预览"
          >
            {overlayCandidates.map((file) => (
              <OverlayLayerImage
                key={`${file.idx}:${file.sha}`}
                auth={auth}
                file={file}
                visible={!hidden.has(file.idx)}
              />
            ))}
          </div>
          <div className="sfl-actions">
            {overlayCandidates.map((file) => {
              const isVisible = !hidden.has(file.idx)
              return (
                <button
                  key={`${file.idx}:${file.sha}`}
                  type="button"
                  className="st-btn st-btn-sm"
                  style={isVisible ? undefined : { opacity: 0.55 }}
                  aria-pressed={isVisible}
                  onClick={() => toggleLayer(file.idx)}
                >
                  {isVisible ? <Eye size={13} /> : <EyeOff size={13} />}
                  <span>{outputLabel(file)}</span>
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

function MiniLayerThumb({ auth, file }: { auth: AuthSession; file: FlowOutputFile }) {
  const url = useSafeFlowMediaUrl(auth, file.sha, file.mime)
  return (
    <span
      style={{
        ...CHECKER_STYLE,
        width: 42,
        height: 32,
        borderRadius: 6,
        border: '1px solid var(--border)',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        overflow: 'hidden',
        flex: 'none',
      }}
      title={file.name || outputLabel(file)}
    >
      {url ? (
        <img
          style={{ width: '100%', height: '100%', objectFit: 'contain', display: 'block' }}
          src={url}
          alt={outputLabel(file)}
          loading="lazy"
          decoding="async"
        />
      ) : (
        <Loader2 size={12} className="st-spin" />
      )}
    </span>
  )
}

export function FlowLayersThumbStrip({
  auth,
  outputs,
  onOpen,
}: {
  auth: AuthSession
  outputs: readonly FlowOutputFile[]
  onOpen: () => void
}) {
  if (outputs.length <= 1) return null
  const previewSlice = outputs.slice(0, 4)
  const extra = outputs.length - previewSlice.length
  return (
    <button
      type="button"
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        padding: 6,
        borderRadius: 10,
        border: '1px solid var(--border)',
        background: 'var(--elevated)',
        cursor: 'pointer',
        width: 'fit-content',
        maxWidth: '100%',
      }}
      aria-label={`查看全部 ${outputs.length} 个图层`}
      onClick={onOpen}
    >
      {previewSlice.map((file) => (
        <MiniLayerThumb key={`${file.idx}:${file.sha}`} auth={auth} file={file} />
      ))}
      {extra > 0 && (
        <span style={{ padding: '0 6px', fontSize: 'var(--text-caption)', fontWeight: 600, color: 'var(--muted)' }}>
          +{extra}
        </span>
      )}
    </button>
  )
}
