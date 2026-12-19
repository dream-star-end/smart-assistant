import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { __resetBlobTickets } from '../../hooks/useBlobUrl'
import { createMemoryAuthSession } from '../../lib/authSession'
import { studioApi } from '../../lib/studio/api'
import type { FlowAsset, FlowOutputFile } from '../../lib/studio/flow'
import type { StudioProjectView, StudioTake } from '../../lib/studio/types'
import { buildStoredZip, FlowLayersInspector } from './StudioFlowLayersPreview'
import { StudioFlowLibrary } from './StudioFlowLibrary'

afterEach(() => {
  cleanup()
  __resetBlobTickets()
  vi.restoreAllMocks()
})

const PNG_SHA_1 = '1'.repeat(64)
const PNG_SHA_2 = '2'.repeat(64)
const SVG_SHA = '3'.repeat(64)

function makeView(assets: FlowAsset[], takes: StudioTake[]): StudioProjectView {
  return {
    project: {
      id: 'proj-1',
      title: 'Test Studio',
      brief: 'Brief',
      status: 'running',
      autonomy: 'confirm',
      aspect: '16:9',
      fps: 24,
      targetSec: 10,
      budgetCredits: '500',
      spentCredits: '10',
      reservedCredits: '0',
      settings: {},
      rev: 1,
      createdAt: '2026-12-19T00:00:00Z',
      updatedAt: '2026-12-19T00:00:00Z',
    },
    shots: [
      { id: 'shot-1', ordinal: 0, spec: { title: 'Shot 1' }, status: 'ready', activeTakeId: null },
    ],
    lines: [],
    assets,
    takes,
    events: [],
  }
}

describe('StudioFlowLayersPreview & StudioFlowLibrary layers/SVG flows (OCV5-1398)', () => {
  test('buildStoredZip produces a valid ZIP archive containing all layer filenames', async () => {
    const zip = buildStoredZip([
      { name: 'poster.svg', bytes: new TextEncoder().encode('<svg/>') },
      { name: 'layer_00.png', bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) },
    ])
    expect(zip.type).toBe('application/zip')
    const buf = new Uint8Array(await zip.arrayBuffer())
    // ZIP local file header signature PK\x03\x04
    expect(buf[0]).toBe(0x50)
    expect(buf[1]).toBe(0x4b)
    expect(buf[2]).toBe(0x03)
    expect(buf[3]).toBe(0x04)
    const text = new TextDecoder('latin1').decode(buf)
    expect(text).toContain('poster.svg')
    expect(text).toContain('layer_00.png')
  })

  test('renders SVG via isolated blob: <img> URL and supports grid/overlay toggle', async () => {
    const auth = createMemoryAuthSession(() => {}, 'test-token')
    vi.spyOn(studioApi, 'blobTicket').mockImplementation(async (_a, sha) => ({
      url: `/api/studio/blobs/${sha}?ticket=t`,
      expiresInSeconds: 900,
    }))
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('<svg id="injected-svg-payload" xmlns="http://www.w3.org/2000/svg"/>', {
            status: 200,
          }),
      ),
    )
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:safe-svg-1')
    const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

    const outputs: FlowOutputFile[] = [
      { idx: 0, sha: SVG_SHA, mime: 'image/svg+xml', bytes: 42, name: 'poster.svg', layerIndex: 0 },
      { idx: 1, sha: PNG_SHA_1, mime: 'image/png', bytes: 1200, name: 'layer_01.png', layerIndex: 1 },
      { idx: 2, sha: PNG_SHA_2, mime: 'image/png', bytes: 800, name: 'layer_02.png', layerIndex: 2 },
    ]

    const { container, unmount } = render(
      <FlowLayersInspector auth={auth} outputs={outputs} bundlePrefix="flow-svg-test" />,
    )

    await waitFor(() => {
      const svgImg = container.querySelector('img[src="blob:safe-svg-1"]')
      expect(svgImg).not.toBeNull()
    })
    expect(createUrl).toHaveBeenCalled()
    // Must NEVER inject raw SVG markup into DOM
    expect(container.querySelector('#injected-svg-payload')).toBeNull()
    expect(container.querySelector('.sfl-layer-thumb-box svg')).toBeNull()

    // Switch to overlay mode and toggle a layer
    fireEvent.click(screen.getByRole('button', { name: /叠加预览/ }))
    const layerBtn = screen.getByRole('button', { name: '图层 1' })
    expect(layerBtn).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(layerBtn)
    expect(layerBtn).toHaveAttribute('aria-pressed', 'false')

    unmount()
    expect(revokeUrl).toHaveBeenCalledWith('blob:safe-svg-1')
    vi.unstubAllGlobals()
  })

  test('StudioFlowLibrary offers layers & SVG actions on raster images and wires remix drafts', async () => {
    const auth = createMemoryAuthSession(() => {}, 'test-token')
    vi.spyOn(studioApi, 'blobTicket').mockResolvedValue({
      url: `/api/studio/blobs/${PNG_SHA_1}?ticket=t`,
      expiresInSeconds: 900,
    })
    const onRemix = vi.fn()
    const asset: FlowAsset = {
      id: 'asset-img-1',
      kind: 'reference',
      name: 'Sunset Fox',
      locked: false,
      descriptor: null,
      blobSha: PNG_SHA_1,
      voiceId: null,
      createdAt: '2026-12-19T00:00:00Z',
      meta: {
        source: 'google_flow',
        mime: 'image/png',
        flow: {
          mode: 't2i',
          prompt: 'Red fox at sunset',
          aspect: '16:9',
          model: 'nano3',
          sources: [],
          requestId: 'req-1',
          maxCredits: 10,
        },
      },
    }
    const take: StudioTake = {
      id: 'take-1',
      ownerKind: 'bible',
      ownerId: asset.id,
      version: 1,
      provider: 'flow-image',
      model: 'nano3',
      op: 'image.generate',
      status: 'succeeded',
      errorCode: null,
      costCredits: '10',
      qa: null,
      blobSha: PNG_SHA_1,
      createdAt: '2026-12-19T00:00:05Z',
      finishedAt: '2026-12-19T00:00:10Z',
    }

    render(
      <StudioFlowLibrary
        auth={auth}
        view={makeView([asset], [take])}
        selected={[]}
        highlightId={null}
        onRemix={onRemix}
        onApplied={vi.fn()}
        onRefresh={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /拆解 RGBA 图层/ }))
    expect(onRemix).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'layers',
        model: 'nano3',
        sources: [{ assetId: 'asset-img-1' }],
      }),
    )

    fireEvent.click(screen.getByRole('button', { name: /导出分层 SVG/ }))
    expect(onRemix).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'svg',
        model: 'nano3',
        embedSvg: true,
        sources: [{ assetId: 'asset-img-1' }],
      }),
    )
  })
})
