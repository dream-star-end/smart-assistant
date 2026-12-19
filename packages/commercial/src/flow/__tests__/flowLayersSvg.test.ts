import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import type { FlowBilling, FlowSettleInput, FlowSettleResult } from '../billing.js'
import { FlowBridgeHub } from '../hub.js'
import {
  FLOW_LIMITS,
  computeSettledPlatformCredits,
  estimateFlowJobQuote,
  parseFlowSubmission,
  resolveFlowPricingConfig,
  sha256Bytes,
  sha256Hex,
  sniffFlowMime,
} from '../protocol.js'
import type { FlowJobFinish, FlowJobInsert, FlowJobRecord, FlowStore } from '../store.js'
import { validateSanitizedSvg } from '../svgSanitize.js'
import { parseStudioFlow } from '../../media-studio/orchestrator/flowStudio.js'

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f80f00000101000518d84e0000000049454e44ae426082',
  'hex',
)
const CLEAN_SVG = Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><g id="bg"><image href="data:image/png;base64,${TINY_PNG.toString('base64')}" width="100" height="100"/><text x="10" y="20">Hello</text></g></svg>`,
  'utf8',
)

function makeMemoryStore(validToken: string): FlowStore & { jobs: Map<string, FlowJobRecord> } {
  const credHash = sha256Bytes(validToken)
  const jobs = new Map<string, FlowJobRecord>()
  return {
    jobs,
    async insertJob(row: FlowJobInsert) {
      if (jobs.has(row.id)) return
      jobs.set(row.id, {
        id: row.id,
        userId: row.userId,
        kind: row.kind,
        mode: row.mode,
        model: row.model,
        aspect: row.aspect,
        durationSec: row.durationSec,
        status: 'queued',
        errorCode: null,
        upstreamErrorCode: null,
        files: null,
        flowMediaIds: null,
        flowProjectId: null,
        flowCredits: null,
        priceCredits: row.priceCredits,
        costCredits: null,
        debitedCredits: null,
        ledgerId: null,
        queuedAt: new Date().toISOString(),
        startedAt: null,
        finishedAt: null,
      })
    },
    async markDispatched(id) {
      const r = jobs.get(id)
      if (r && r.status === 'queued') r.status = 'dispatched'
    },
    async markRunning(id) {
      const r = jobs.get(id)
      if (r && (r.status === 'queued' || r.status === 'dispatched')) r.status = 'running'
    },
    async finishJob(id, fin: FlowJobFinish) {
      const r = jobs.get(id)
      if (!r || r.status === 'succeeded' || r.status === 'failed' || r.status === 'cancelled') return
      r.status = fin.status
      r.errorCode = fin.errorCode
      r.upstreamErrorCode = fin.upstreamErrorCode
      r.files = fin.files
      r.flowMediaIds = fin.flowMediaIds
      r.flowProjectId = fin.flowProjectId
      r.flowCredits = fin.flowCredits
      r.finishedAt = new Date().toISOString()
    },
    async findJob(userId, id) {
      const r = jobs.get(id)
      return r && r.userId === userId ? r : null
    },
    async countRecent() {
      return { hour: 0, day: 0 }
    },
    async openCredits() {
      return 0n
    },
    async failOrphans() {
      return 0
    },
    async findCredential(hash) {
      return hash.equals(credHash) ? { id: 'cred-1' } : null
    },
    async touchCredential() {},
  }
}

function makeFakeBilling(): FlowBilling & { settled: FlowSettleInput[] } {
  const pricing = resolveFlowPricingConfig()
  const settled: FlowSettleInput[] = []
  return {
    pricing,
    settled,
    quote: (input) => estimateFlowJobQuote(input, pricing),
    async ensureBalance() {},
    async settle(input): Promise<FlowSettleResult> {
      settled.push(input)
      const calc = computeSettledPlatformCredits(
        {
          kind: input.kind,
          reportedFlowCredits: input.reportedFlowCredits,
          estimatedFlowCredits: input.estimatedFlowCredits,
        },
        pricing,
      )
      return {
        flowCredits: calc.flowCredits,
        costCredits: calc.platformCredits,
        debitedCredits: calc.platformCredits,
        ledgerId: 42n,
        clamped: false,
      }
    },
    async outcome() {
      return { charged: false, costCredits: null, debitedCredits: null }
    },
  }
}

describe('Flow layers & svg protocol, SVG validation, and hub lifecycle (OCV5-1398)', () => {
  it('validates layers and svg submissions cleanly', () => {
    const b64 = TINY_PNG.toString('base64')
    const layers = parseFlowSubmission({
      kind: 'image',
      mode: 'layers',
      model: 'nano3',
      sources: [{ base64: b64, role: 'base' }],
    })
    assert.equal(layers.mode, 'layers')
    assert.equal(layers.prompt, '')
    assert.equal(layers.sources.length, 1)

    // Rejects non-nano3 or missing/extra source for layers
    assert.throws(
      () => parseFlowSubmission({ kind: 'image', mode: 'layers', model: 'imagen4', sources: [{ base64: b64 }] }),
      { code: 'FLOW_INVALID_REQUEST' },
    )
    assert.throws(
      () => parseFlowSubmission({ kind: 'image', mode: 'layers', model: 'nano3', sources: [] }),
      { code: 'FLOW_INVALID_REQUEST' },
    )
    assert.throws(
      () =>
        parseFlowSubmission({
          kind: 'image',
          mode: 'layers',
          model: 'nano3',
          sources: [{ base64: b64 }, { base64: b64 }],
        }),
      { code: 'FLOW_INVALID_REQUEST' },
    )

    // SVG accepts 0..14 sources and defaults embedSvg to true
    const svg = parseFlowSubmission({
      kind: 'image',
      mode: 'svg',
      prompt: 'Layered coffee poster',
      aspect: '3:4',
      sources: [
        { base64: b64, role: 'base' },
        ...Array.from({ length: 13 }, () => ({ base64: b64, role: 'ref' as const })),
      ],
    })
    assert.equal(svg.mode, 'svg')
    assert.equal(svg.embedSvg, true)
    assert.equal(svg.sources.length, 14)

    // Rejects >14 sources or empty prompt for svg
    assert.throws(
      () =>
        parseFlowSubmission({
          kind: 'image',
          mode: 'svg',
          prompt: 'Too many',
          sources: Array.from({ length: 15 }, () => ({ base64: b64, role: 'ref' as const })),
        }),
      { code: 'FLOW_INVALID_REQUEST' },
    )
    assert.throws(
      () => parseFlowSubmission({ kind: 'image', mode: 'svg', prompt: '   ' }),
      { code: 'FLOW_INVALID_REQUEST' },
    )
  })

  it('validates sanitized SVG and rejects XSS/XXE/external URLs', () => {
    assert.equal(sniffFlowMime(CLEAN_SVG), 'image/svg+xml')
    assert.deepEqual(validateSanitizedSvg(CLEAN_SVG), { ok: true })

    const badPayloads = [
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div>x</div></foreignObject></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>',
      '<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg>&x;</svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="javascript:alert(1)"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="data:image/svg+xml;base64,PHN2Zz4="/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/a.png"/></svg>',
    ]
    for (const bad of badPayloads) {
      const res = validateSanitizedSvg(Buffer.from(bad, 'utf8'))
      assert.equal(res.ok, false, `expected rejection for: ${bad}`)
    }
  })

  it('hub routes layers/svg directly to CLI worker, persists multi-layer files, and bills fixed 10 credits', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'flow-layers-svg-'))
    const store = makeMemoryStore('fbr_testtoken1234567890abcd')
    const billing = makeFakeBilling()
    const hub = new FlowBridgeHub({
      personalStudio: true,
      store,
      billing,
      stateRoot: dir,
      allowedUids: 'all',
      concurrency: 1,
      queueMax: 4,
      queueWaitMs: 10_000,
      userInflightMax: 2,
      quotas: { imagePerHour: 20, imagePerDay: 50, videoPerHour: 10, videoPerDay: 20 },
      orphanGraceMs: 5000,
    })
    try {
      const hello = await hub.hello({ credentialId: 'cred-1', bridgeVersion: '1.0', hostnameHash: null })
      assert.equal(hello.limits.max_result_files, FLOW_LIMITS.max_result_files)
      assert.equal(hello.limits.max_source_images, FLOW_LIMITS.max_source_images)

      // Submit SVG job as uid='3' under personalStudio=true: must NOT require studio_browser!
      const spec = parseFlowSubmission({
        kind: 'image',
        mode: 'svg',
        model: 'nano3',
        prompt: 'Layered neon sign',
        aspect: '3:4',
        embed_svg: true,
      })
      const jobId = await hub.submit('3', null, spec)
      const wire = await hub.poll(hello.session_id, 50)
      assert.ok(wire)
      assert.equal(wire.studio_browser, undefined)
      assert.equal(wire.mode, 'svg')
      assert.equal(wire.embed_svg, true)

      await hub.heartbeat(wire.job_id, wire.job_nonce, hello.session_id)
      const layer1 = Buffer.concat([TINY_PNG, Buffer.from('l1')])
      const layer2 = Buffer.concat([TINY_PNG, Buffer.from('l2')])
      await hub.putChunk(wire.job_id, wire.job_nonce, hello.session_id, 0, 0, CLEAN_SVG, sha256Hex(CLEAN_SVG))
      await hub.putChunk(wire.job_id, wire.job_nonce, hello.session_id, 1, 0, layer1, sha256Hex(layer1))
      await hub.putChunk(wire.job_id, wire.job_nonce, hello.session_id, 2, 0, layer2, sha256Hex(layer2))

      await hub.result(wire.job_id, hello.session_id, {
        job_nonce: wire.job_nonce,
        ok: true,
        flow_credits: 0,
        flow_media_ids: ['svg-0', 'l1', 'l2'],
        flow_project_id: 'proj-svg',
        files: [
          { idx: 0, mime: 'image/svg+xml', bytes: CLEAN_SVG.length, sha256: sha256Hex(CLEAN_SVG), chunks: 1, name: 'neon.svg', layer_index: 0 },
          { idx: 1, mime: 'image/png', bytes: layer1.length, sha256: sha256Hex(layer1), chunks: 1, name: 'layer_01.png', layer_index: 1 },
          { idx: 2, mime: 'image/png', bytes: layer2.length, sha256: sha256Hex(layer2), chunks: 1, name: 'layer_02.png', layer_index: 2 },
        ],
      })

      const view = await hub.view('3', jobId, 0)
      assert.equal(view?.status, 'succeeded')
      assert.equal(view?.files.length, 3)
      assert.equal(view?.files[0]?.mime, 'image/svg+xml')
      assert.equal(view?.files[0]?.name, 'neon.svg')
      assert.equal(view?.files[0]?.layer_index, 0)
      assert.equal(view?.cost_credits, 10)
      assert.equal(billing.settled.length, 1)
      assert.equal(billing.settled[0]?.mode, 'svg')

      const f0 = await hub.fileFor('3', jobId, 0)
      assert.ok(f0)
      assert.ok(f0.path.endsWith('.svg'))
      assert.deepEqual(await readFile(f0.path), CLEAN_SVG)

      // Rogue worker uploading unsanitized SVG is rejected with 0 billing
      const badJobId = await hub.submit('3', null, spec)
      const badWire = await hub.poll(hello.session_id, 50)
      assert.ok(badWire)
      await hub.heartbeat(badWire.job_id, badWire.job_nonce, hello.session_id)
      const xssSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8')
      await hub.putChunk(badWire.job_id, badWire.job_nonce, hello.session_id, 0, 0, xssSvg, sha256Hex(xssSvg))
      await assert.rejects(
        hub.result(badWire.job_id, hello.session_id, {
          job_nonce: badWire.job_nonce,
          ok: true,
          files: [{ idx: 0, mime: 'image/svg+xml', bytes: xssSvg.length, sha256: sha256Hex(xssSvg), chunks: 1 }],
        }),
        { code: 'FLOW_RESULT_CORRUPT' },
      )
      assert.equal((await hub.view('3', badJobId, 0))?.status, 'failed')
      assert.equal(billing.settled.length, 1) // still 1: failed job billed 0
    } finally {
      await hub.stop()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('parseStudioFlow validates layers and svg drafts cleanly', () => {
    const reqId = '11111111-1111-4111-8111-111111111111'
    const assetId = '22222222-2222-4222-8222-222222222222'
    const layers = parseStudioFlow({
      requestId: reqId,
      mode: 'layers',
      prompt: '',
      model: 'nano3',
      aspect: '16:9',
      sources: [{ assetId }],
      maxCredits: 10,
    })
    assert.equal(layers.providerId, 'flow-image')
    assert.equal(layers.input.mode, 'layers')

    const svg = parseStudioFlow({
      requestId: reqId,
      mode: 'svg',
      prompt: 'Poster',
      model: 'nano3',
      aspect: '3:4',
      embedSvg: true,
      sources: Array.from({ length: 14 }, () => ({ assetId })),
      maxCredits: 10,
    })
    assert.equal(svg.input.embedSvg, true)
    assert.equal(svg.input.sources.length, 14)

    assert.throws(
      () =>
        parseStudioFlow({
          requestId: reqId,
          mode: 'layers',
          prompt: '',
          model: 'imagen4',
          aspect: '16:9',
          sources: [{ assetId }],
          maxCredits: 10,
        }),
      { code: 'STUDIO_FLOW_INPUT' },
    )
  })
})
