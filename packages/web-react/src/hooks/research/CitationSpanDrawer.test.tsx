import type { EvidenceManifest } from '@openclaude/protocol/research'
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ClaimList } from '../../components/chat/researchEvidence'
import { ToastProvider } from '../../components/ui'
import type { LocatedSpan, ResearchSourceRecord } from '../../lib/api/wave4Api'
import { createMemoryAuthSession } from '../../lib/authSession'
import { ProjectScopeProvider } from '../useProjectScope'
import { clearResearchPdfCacheForTest } from './PdfPageBboxPreview'

const mockPdfGetDocument = vi.fn()
vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: (...args: unknown[]) => mockPdfGetDocument(...args),
}))
vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({
  default: '/mock-pdf.worker.mjs',
}))

const origFetch = globalThis.fetch

afterEach(() => {
  cleanup()
  globalThis.fetch = origFetch
  clearResearchPdfCacheForTest()
  mockPdfGetDocument.mockReset()
  vi.restoreAllMocks()
})

const MOCK_VERIFIED_SOURCE: ResearchSourceRecord = {
  id: 'src-1',
  title: 'Attention Is All You Need',
  authors: [{ name: 'Ashish Vaswani' }, { name: 'Noam Shazeer' }],
  year: 2017,
  venue: 'NeurIPS',
  doi: '10.48550/arXiv.1706.03762',
  arxivId: '1706.03762',
  oa: { isOA: true, url: 'https://arxiv.org/abs/1706.03762' },
  retracted: false,
  identifiersVerified: true,
}

const MOCK_SPAN: LocatedSpan = {
  docId: 'doc:abc123',
  title: 'Attention Is All You Need',
  lang: 'en',
  spanId: 's0',
  spanIndex: 0,
  totalSpans: 3,
  sectionPath: ['1', 'Introduction'],
  charStart: 0,
  charEnd: 92,
  page: 2,
  pageSource: 'explicit',
  quote:
    'The Transformer relies entirely on self-attention to compute representations of its input and output.',
  contextBefore: 'Recurrent models factor computation along symbol positions.',
  contextAfter: 'In the following sections, we describe the Transformer architecture.',
  beforeSpans: [],
  afterSpans: [{ spanId: 's1', text: 'In the following sections...', charStart: 93, charEnd: 160 }],
  verifiedSource: MOCK_VERIFIED_SOURCE,
}

describe('CitationSpanDrawer · 对话报告原文溯源', () => {
  it('在对话/报告 ClaimList 中点击「原文溯源」直通 CitationSpanDrawer', async () => {
    const auth = createMemoryAuthSession(() => {}, 'jwt-claim-token')
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith('/api/me/research/library/doc%3Aabc123/span/s0')) {
        return new Response(JSON.stringify(MOCK_SPAN), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ projects: [] }), { status: 200 })
    }) as typeof fetch

    const manifest: EvidenceManifest = {
      claims: [
        {
          id: 'c1',
          text: 'Transformer 完全依赖自注意力机制。',
          status: 'verified',
          supports: [{ quoteId: 'q1' }],
        },
      ],
      quotes: [
        {
          id: 'q1',
          sourceId: 'src-1',
          docId: 'doc:abc123',
          spanId: 's0',
          charStart: 0,
          charEnd: 92,
          text: MOCK_SPAN.quote,
        },
      ],
      sources: [MOCK_VERIFIED_SOURCE],
      coverage: { verifiedClaims: 1, totalClaims: 1 },
      gates: {
        quoteFirst: { passed: true, checked: 1, failed: 0 },
        claimBound: { passed: true, checked: 1, failed: 0 },
        identifier: { passed: true, checked: 1, failed: 0 },
        retraction: { passed: true, checked: 1, failed: 0 },
      },
    }

    render(
      <ToastProvider>
        <ProjectScopeProvider auth={auth} chatProjects={[]}>
          <ClaimList manifest={manifest} />
        </ProjectScopeProvider>
      </ToastProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: '[1]' }))
    fireEvent.click(screen.getByTestId('evidence-trace-span-s0'))

    const drawer = await screen.findByTestId('citation-span-drawer')
    expect(drawer).toBeInTheDocument()
    expect(drawer.className).toContain('oc-sheet-in-right')
    expect(drawer.className).toContain('pt-[env(safe-area-inset-top,0px)]')
    expect(await screen.findByTestId('citation-verbatim-quote')).toHaveTextContent(
      'The Transformer relies entirely on self-attention',
    )
    expect(screen.getByTestId('citation-span-prev')).toHaveClass('oc-spring-press')
    expect(screen.getByTestId('citation-span-next')).toHaveClass('oc-spring-press')
    expect(screen.getByTestId('citation-page-badge')).toHaveTextContent('第 2 页 · 原文页码')
    expect(screen.getByTestId('citation-verified-badge')).toHaveTextContent('权威出版源已验证')
    expect(screen.getByTestId('citation-context-before')).toHaveTextContent('Recurrent models')
    expect(screen.getByTestId('citation-context-after')).toHaveTextContent(
      'Transformer architecture',
    )
  })

  it('引用携带 page 与归一化 bbox 时展示页码标签与 SVG 坐标高亮定位预览', async () => {
    const auth = createMemoryAuthSession(() => {}, 'test-token')
    const spanWithBbox: LocatedSpan = {
      ...MOCK_SPAN,
      page: 5,
      bbox: [0.12, 0.24, 0.88, 0.38],
    }
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith('/api/me/research/library/doc%3Aabc123/span/s0')) {
        return new Response(JSON.stringify(spanWithBbox), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ projects: [] }), { status: 200 })
    }) as typeof fetch

    const manifest: EvidenceManifest = {
      claims: [
        {
          id: 'c1',
          text: 'Transformer 完全依赖自注意力机制。',
          status: 'verified',
          supports: [{ quoteId: 'q1' }],
        },
      ],
      quotes: [
        {
          id: 'q1',
          sourceId: 'src-1',
          docId: 'doc:abc123',
          spanId: 's0',
          charStart: 0,
          charEnd: 92,
          text: MOCK_SPAN.quote,
          page: 5,
          bbox: [0.12, 0.24, 0.88, 0.38],
          sectionPath: ['1', 'Introduction'],
        },
      ],
      sources: [MOCK_VERIFIED_SOURCE],
      coverage: { verifiedClaims: 1, totalClaims: 1 },
      gates: {
        quoteFirst: { passed: true, checked: 1, failed: 0 },
        claimBound: { passed: true, checked: 1, failed: 0 },
        identifier: { passed: true, checked: 1, failed: 0 },
        retraction: { passed: true, checked: 1, failed: 0 },
      },
    }

    render(
      <ToastProvider>
        <ProjectScopeProvider auth={auth} chatProjects={[]}>
          <ClaimList manifest={manifest} />
        </ProjectScopeProvider>
      </ToastProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: '[1]' }))
    expect(screen.getByTestId('evidence-quote-page-s0')).toHaveTextContent('第 5 页')
    expect(screen.getByTestId('evidence-quote-bbox-s0')).toHaveTextContent('坐标定位')

    fireEvent.click(screen.getByTestId('evidence-trace-span-s0'))

    expect(await screen.findByTestId('citation-bbox-preview')).toBeInTheDocument()
    expect(screen.getByTestId('citation-bbox-coords')).toHaveTextContent('第 5 页 · X 12%–88% · Y 24%–38%')
    const rect = screen.getByTestId('citation-bbox-rect')
    expect(rect.getAttribute('x')).toBe('12')
    expect(rect.getAttribute('width')).toBe('76')
    expect(Number(rect.getAttribute('y'))).toBeCloseTo(33.84, 1)
    expect(Number(rect.getAttribute('height'))).toBeCloseTo(19.74, 1)
  })

  it('当 pdfAvailable=true 时按需渲染真实 PDF 原文页并叠加语义 CSS 变量 bbox 高亮；PDF 拉取失败时无缝降级 PageBboxPreview', async () => {
    const auth = createMemoryAuthSession(() => {}, 'test-token')
    const pdfSpan: LocatedSpan = {
      ...MOCK_SPAN,
      page: 2,
      bbox: [0.15, 0.25, 0.85, 0.4],
      pdfAvailable: true,
    }

    const renderSpy = vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() }))
    const cleanupSpy = vi.fn()
    mockPdfGetDocument.mockReturnValue({
      promise: Promise.resolve({
        numPages: 6,
        getPage: vi.fn(async () => ({
          getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }),
          render: renderSpy,
          cleanup: cleanupSpy,
        })),
        destroy: vi.fn(async () => {}),
      }),
    })

    const origGetContext = HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.getContext = vi.fn(
      () => ({}) as CanvasRenderingContext2D,
    ) as unknown as typeof HTMLCanvasElement.prototype.getContext

    try {
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.startsWith('/api/me/research/library/doc%3Aabc123/span/s0')) {
          return new Response(JSON.stringify(pdfSpan), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url === '/api/me/research/library/doc%3Aabc123/pdf') {
          return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]), {
            status: 200,
            headers: { 'content-type': 'application/pdf' },
          })
        }
        return new Response(JSON.stringify({ projects: [] }), { status: 200 })
      }) as typeof fetch

      const manifest: EvidenceManifest = {
        claims: [{ id: 'c1', text: 'Transformer 完全依赖自注意力机制。', status: 'verified', supports: [{ quoteId: 'q1' }] }],
        quotes: [
          {
            id: 'q1',
            sourceId: 'src-1',
            docId: 'doc:abc123',
            spanId: 's0',
            charStart: 0,
            charEnd: 92,
            text: MOCK_SPAN.quote,
            page: 2,
            bbox: [0.15, 0.25, 0.85, 0.4],
          },
        ],
        sources: [MOCK_VERIFIED_SOURCE],
        coverage: { verifiedClaims: 1, totalClaims: 1 },
        gates: {
          quoteFirst: { passed: true, checked: 1, failed: 0 },
          claimBound: { passed: true, checked: 1, failed: 0 },
          identifier: { passed: true, checked: 1, failed: 0 },
          retraction: { passed: true, checked: 1, failed: 0 },
        },
      }

      render(
        <ToastProvider>
          <ProjectScopeProvider auth={auth} chatProjects={[]}>
            <ClaimList manifest={manifest} />
          </ProjectScopeProvider>
        </ToastProvider>,
      )

      fireEvent.click(screen.getByRole('button', { name: '[1]' }))
      fireEvent.click(screen.getByTestId('evidence-trace-span-s0'))

      expect(await screen.findByTestId('citation-pdf-page-preview')).toBeInTheDocument()
      expect(await screen.findByTestId('citation-pdf-canvas')).toBeInTheDocument()
      const rect = screen.getByTestId('citation-bbox-rect')
      expect(rect.getAttribute('fill')).toBe('var(--accent)')
      expect(rect.getAttribute('stroke')).toBe('var(--accent)')
      expect(rect.getAttribute('x')).toBe('15')
      expect(rect.getAttribute('y')).toBe('25')
      await waitFor(() => expect(renderSpy).toHaveBeenCalledTimes(1))

      // PDF 拉取 404 时无缝回落 PageBboxPreview
      cleanup()
      clearResearchPdfCacheForTest()
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.startsWith('/api/me/research/library/doc%3Aabc123/span/s0')) {
          return new Response(JSON.stringify(pdfSpan), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url === '/api/me/research/library/doc%3Aabc123/pdf') {
          return new Response('not found', { status: 404 })
        }
        return new Response(JSON.stringify({ projects: [] }), { status: 200 })
      }) as typeof fetch

      render(
        <ToastProvider>
          <ProjectScopeProvider auth={auth} chatProjects={[]}>
            <ClaimList manifest={manifest} />
          </ProjectScopeProvider>
        </ToastProvider>,
      )
      fireEvent.click(screen.getByRole('button', { name: '[1]' }))
      fireEvent.click(screen.getByTestId('evidence-trace-span-s0'))
      expect(await screen.findByTestId('citation-bbox-preview')).toBeInTheDocument()
    } finally {
      HTMLCanvasElement.prototype.getContext = origGetContext
    }
  })

  it('支持 MiniCheck 一键「核验此论断」、连续引用上一条/下一条切换与一键复制规范引文', async () => {
    const auth = createMemoryAuthSession(() => {}, 'test-token')
    const span2: LocatedSpan = {
      ...MOCK_SPAN,
      spanId: 's1',
      spanIndex: 1,
      page: 3,
      quote: 'Multi-head attention allows the model to jointly attend to information from different representation subspaces.',
    }
    const verifyPayloads: unknown[] = []
    const writeTextSpy = vi.fn(async (_text: string) => {})
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextSpy },
      configurable: true,
    })

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith('/api/me/research/library/doc%3Aabc123/span/s0')) {
        return new Response(JSON.stringify(MOCK_SPAN), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.startsWith('/api/me/research/library/doc%3Aabc123/span/s1')) {
        return new Response(JSON.stringify(span2), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url === '/api/me/research/verify-claim' && init?.method === 'POST') {
        verifyPayloads.push(JSON.parse(String(init.body ?? '{}')))
        return new Response(
          JSON.stringify({
            verdict: 'supported',
            score: 0.91,
            threshold: 0.5,
            explanation: '原文证据直接支持该论断（MiniCheck 91%）：自注意力表述一致',
            evidenceGrade: 'A',
            backend: 'llm',
            docId: 'doc:abc123',
            spanId: 's0',
            page: 2,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ projects: [] }), { status: 200 })
    }) as typeof fetch

    const manifest: EvidenceManifest = {
      claims: [
        {
          id: 'c1',
          text: 'Transformer 完全依赖自注意力机制。',
          status: 'verified',
          evidenceGrade: 'A',
          verdict: {
            verifier: 'oc-cite',
            quoteBound: true,
            identifierVerified: true,
            retracted: false,
            entailmentScore: 0.88,
            evidenceGrade: 'A',
          },
          supports: [{ quoteId: 'q1' }],
        },
        {
          id: 'c2',
          text: '多头注意力支持跨子空间联合建模。',
          status: 'verified',
          evidenceGrade: 'A',
          supports: [{ quoteId: 'q2' }],
        },
      ],
      quotes: [
        {
          id: 'q1',
          sourceId: 'src-1',
          docId: 'doc:abc123',
          spanId: 's0',
          charStart: 0,
          charEnd: 92,
          text: MOCK_SPAN.quote,
          page: 2,
          evidenceGrade: 'A',
        },
        {
          id: 'q2',
          sourceId: 'src-1',
          docId: 'doc:abc123',
          spanId: 's1',
          charStart: 93,
          charEnd: 200,
          text: span2.quote,
          page: 3,
          evidenceGrade: 'A',
        },
      ],
      sources: [MOCK_VERIFIED_SOURCE],
      coverage: { verifiedClaims: 2, totalClaims: 2 },
      gates: {
        quoteFirst: { passed: true, checked: 2, failed: 0 },
        claimBound: { passed: true, checked: 2, failed: 0 },
        identifier: { passed: true, checked: 1, failed: 0 },
        retraction: { passed: true, checked: 1, failed: 0 },
      },
    }

    render(
      <ToastProvider>
        <ProjectScopeProvider auth={auth} chatProjects={[]}>
          <ClaimList manifest={manifest} />
        </ProjectScopeProvider>
      </ToastProvider>,
    )

    expect(screen.getByTestId('claim-minicheck-c1')).toHaveTextContent('MiniCheck 88%')
    const refButtons = screen.getAllByRole('button', { name: '[1]' })
    fireEvent.click(refButtons[0]!)
    expect(screen.getByTestId('evidence-grade-s0')).toHaveTextContent('A 级原文锚定')
    fireEvent.click(screen.getByTestId('evidence-trace-span-s0'))

    expect(await screen.findByTestId('citation-grade-badge')).toHaveTextContent('A 级原文坐标锚定')
    expect(screen.getByTestId('citation-minicheck-badge')).toHaveTextContent('MiniCheck 支持 88%')

    // 一键核验此论断
    fireEvent.click(screen.getByTestId('citation-verify-claim-btn'))
    expect(await screen.findByTestId('citation-minicheck-result')).toHaveTextContent('MiniCheck 91%')
    expect(verifyPayloads[0]).toEqual({
      claim: 'Transformer 完全依赖自注意力机制。',
      docId: 'doc:abc123',
      spanId: 's0',
    })

    // 一键复制规范引文（含页码/DOI/逐字摘录）
    fireEvent.click(screen.getByTestId('citation-copy-formatted'))
    await waitFor(() => expect(writeTextSpy).toHaveBeenCalledTimes(1))
    const copiedText = String(writeTextSpy.mock.calls[0]?.[0] ?? '')
    expect(copiedText).toContain('Attention Is All You Need')
    expect(copiedText).toContain('p. 2')
    expect(copiedText).toContain('DOI: 10.48550/arXiv.1706.03762')
    expect(copiedText).toContain('self-attention')

    // 连续审阅：切换至下一条引用 / 上一条引用
    expect(screen.getByTestId('citation-item-counter')).toHaveTextContent('引用 1 / 2')
    fireEvent.click(screen.getByTestId('citation-item-next'))
    expect(screen.getByTestId('citation-item-counter')).toHaveTextContent('引用 2 / 2')
    expect(await screen.findByTestId('citation-verbatim-quote')).toHaveTextContent('Multi-head attention')

    fireEvent.click(screen.getByTestId('citation-item-prev'))
    expect(screen.getByTestId('citation-item-counter')).toHaveTextContent('引用 1 / 2')
    expect(await screen.findByTestId('citation-verbatim-quote')).toHaveTextContent('self-attention')
  })
})
