import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { type ContainerIdentityRepo, hashSecret } from '../../auth/containerIdentity.js'
import { studioAccess } from '../access.js'
import { type StudioHttpDeps, enrichCreativeCapabilities } from '../http.js'
import { STUDIO_AGENT_INTERNAL_PREFIX, makeStudioInternalHandler } from '../internalHttp.js'

const TEST_SECRET = 'a'.repeat(64)
const VALID_TOKEN = `oc-v3.101.${TEST_SECRET}`
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const MP3_BYTES = Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00hello-mp3')
const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const NODE_ID = '22222222-2222-4222-8222-222222222222'
const TAKE_ID = '33333333-3333-4333-8333-333333333333'
const ASSET_ID = '44444444-4444-4444-8444-444444444444'
const TEMPLATE_ID = '55555555-5555-4555-8555-555555555555'
const ANN_ID = '66666666-6666-4666-8666-666666666666'

function makeIdentityRepo(userId = 7): ContainerIdentityRepo {
  return {
    async findActiveByHostAndBoundIp(hostUuid: string, boundIp: string) {
      if (hostUuid !== 'host-1' || boundIp !== '127.0.0.1') return null
      return {
        id: 101,
        user_id: userId,
        host_uuid: hostUuid,
        bound_ip: boundIp,
        secret_hash: hashSecret(TEST_SECRET),
      }
    },
  }
}

async function startServer(handler: ReturnType<typeof makeStudioInternalHandler>) {
  const srv: Server = createServer((req, res) => {
    void handler(req, res, { hostUuid: 'host-1', boundIp: '127.0.0.1' })
  })
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const port = (srv.address() as AddressInfo).port
  return {
    baseUrl: `http://127.0.0.1:${port}${STUDIO_AGENT_INTERNAL_PREFIX}`,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  }
}

describe('media-studio internalHttp (/internal/v3/studio/*)', () => {
  let tmpDir: string
  let blobPath: string
  let blobSha: string

  before(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'oc-studio-internal-'))
    blobPath = join(tmpDir, 'sample.png')
    await writeFile(blobPath, PNG_BYTES)
    blobSha = createHash('sha256').update(PNG_BYTES).digest('hex')
  })

  after(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  test('oc-studio align previews actual PCM, pins the edit and preserves manual style/other tracks on explicit replacement', async () => {
    const script = join(tmpDir, 'script.txt')
    await writeFile(script, '女儿：爸？\n父亲：哎！')
    const pcm = Buffer.alloc(32000)
    pcm.fill(12, 3200, 9600)
    pcm.fill(30, 19200, 28800)
    await writeFile(join(tmpDir, 'wave.pcm'), pcm)
    const timeline = {
      revisionId: TAKE_ID, clips: [], audioTracks: [{ id: 'music', gainDb: -3 }], subtitles: 'srt',
      captionTrack: { style: { sizePct: 4 }, cues: [{ text: '人工版', startSec: 0, endSec: 1 }] },
    }
    const patches: unknown[] = []
    const meta = {
      job: { kind: 'captions', sourceId: TAKE_ID }, sourceBlobSha: blobSha,
      cues: [{ text: '爸。哎。', startSec: 0, endSec: 2 }],
    }
    const studio = {
      access: studioAccess({ OC_STUDIO_ENABLED: true, OC_STUDIO_ALLOWED_UIDS: [] }),
      blobs: { open: async () => ({ path: blobPath, mime: 'audio/wav' }) },
      store: {
        projectOwned: async () => true,
        projectView: async () => ({
          project: { id: PROJECT_ID }, assets: [{ id: ASSET_ID, meta }],
          takes: [{ id: TAKE_ID, status: 'succeeded', blobSha }],
        }),
      },
      workflowStore: {
        listTemplates: async () => ({}),
        getGraph: async () => ({ timeline }),
        patchGraph: async (_uid: string, _pid: string, patch: { timeline: typeof timeline }) => {
          patches.push(patch)
          return { timeline: { ...patch.timeline, revisionId: NODE_ID } }
        },
      },
      compose: {
        configured: () => true,
        prepare: async () => ({ inDir: tmpDir, outDir: tmpDir }),
        run: async () => ({ stdoutJson: { durationSec: 2, hasAudio: true } }),
        cleanup: async () => {},
      },
    } as unknown as StudioHttpDeps
    const srv = await startServer(makeStudioInternalHandler({
      identityRepo: makeIdentityRepo(), studio, lookupUserRole: async () => 'admin',
    }))
    const cli = fileURLToPath(new URL('../../../agent-sandbox/platform-runtime/bin/oc-studio.py', import.meta.url))
    const align = (...args: string[]) => promisify(execFile)('python3', [
      cli, 'align', PROJECT_ID, '--script-file', script, '--stt-asset', ASSET_ID, '--json', ...args,
    ], { env: { ...process.env, OPENCLAUDE_V3_MASTER_BASE_URL: new URL(srv.baseUrl).origin, OPENCLAUDE_V3_CONTAINER_TOKEN: VALID_TOKEN } })
    try {
      const preview = JSON.parse((await align()).stdout)
      assert.equal(preview.applied, false)
      assert.deepEqual(preview.captionTrack.cues, [
        { text: '爸？', speaker: '女儿', startSec: 0.2, endSec: 0.6 },
        { text: '哎！', speaker: '父亲', startSec: 1.2, endSec: 1.8 },
      ])
      await assert.rejects(align('--apply', preview.previewId), /STUDIO_MANUAL_CAPTIONS/)
      await assert.rejects(align('--apply', preview.previewId, '--offset-sec', '2', '--replace-manual'), /STUDIO_REVISION_CHANGED/)
      assert.equal(patches.length, 0)
      const saved = JSON.parse((await align('--apply', preview.previewId, '--replace-manual')).stdout)
      assert.equal(saved.revisionId, NODE_ID)
      assert.deepEqual(patches, [{
        expectedRevisionId: TAKE_ID,
        timeline: { ...timeline, captionTrack: { ...timeline.captionTrack, cues: preview.captionTrack.cues } },
      }])
      meta.sourceBlobSha = 'b'.repeat(64)
      await assert.rejects(align(), /STUDIO_SOURCE_CHANGED/)
      assert.equal(patches.length, 1)
    } finally {
      await srv.close()
    }
  })

  test('rejects invalid token with 401 and disabled studio with 200/403', async () => {
    const handler = makeStudioInternalHandler({
      identityRepo: makeIdentityRepo(9),
      studio: undefined,
    })
    const srv = await startServer(handler)
    try {
      const unauth = await fetch(`${srv.baseUrl}/status`)
      assert.equal(unauth.status, 401)
      const badSecret = await fetch(`${srv.baseUrl}/status`, {
        headers: { Authorization: `Bearer oc-v3.101.${'b'.repeat(64)}` },
      })
      assert.equal(badSecret.status, 401)
    } finally {
      await srv.close()
    }

    const disabledHandler = makeStudioInternalHandler({
      identityRepo: makeIdentityRepo(9),
      studio: {
        access: studioAccess({ OC_STUDIO_ENABLED: true, OC_STUDIO_ALLOWED_UIDS: ['3'] }),
      } as unknown as StudioHttpDeps,
      lookupUserRole: async () => 'member',
    })
    const disabledSrv = await startServer(disabledHandler)
    try {
      const st = await fetch(`${disabledSrv.baseUrl}/status`, {
        headers: { Authorization: `Bearer ${VALID_TOKEN}` },
      })
      assert.equal(st.status, 200)
      assert.deepEqual(await st.json(), { enabled: false, reason: 'STUDIO_NOT_ENABLED' })

      const denied = await fetch(`${disabledSrv.baseUrl}/projects`, {
        headers: { Authorization: `Bearer ${VALID_TOKEN}` },
      })
      assert.equal(denied.status, 403)
      const body = (await denied.json()) as { error: { code: string } }
      assert.equal(body.error.code, 'STUDIO_NOT_ENABLED')
    } finally {
      await disabledSrv.close()
    }
  })

  test('covers status, projects, long-poll wait, auto-rev PATCH, workflow, creative, flow, uploads & blobs', async () => {
    const calls: Array<{ fn: string; args: unknown[] }> = []
    let pollCount = 0
    let soundReady = false

    const studio = {
      access: studioAccess({ OC_STUDIO_ENABLED: true, OC_STUDIO_ALLOWED_UIDS: [] }),
      directorModels: async () => [{ id: 'gpt-6.3-astra', label: 'GPT' }],
      providers: {
        describe: () => ({ kinds: [{ kind: 'image', state: 'ready', providers: [] }] }),
        get: (id: string) =>
          id === 'music-catalog'
            ? {
                kind: 'music',
                status: () => ({ state: 'ready' }),
                search: async (_u: unknown, q: unknown) => {
                  calls.push({ fn: 'music.search', args: [q] })
                  return { tracks: [{ id: 'tr-1', title: 'Calm Piano' }] }
                },
              }
            : undefined,
      },
      creative: {
        allowed: () => true,
        prepareSound: async () => { soundReady = true },
        capabilities: () => ({ engine: true, sfx: true, edge: true, upscale: true,
          ...(soundReady ? { sound: { voice: true } } : {}) }),
      },
      blobs: {
        open: async (_uid: bigint, sha: string) =>
          sha === blobSha ? { path: blobPath, bytes: PNG_BYTES.length, mime: 'image/png', sha } : null,
        openCatalog: async () => null,
        put: async (args: { source: Buffer; mime: string }) => ({
          sha: createHash('sha256').update(args.source).digest('hex'),
          bytes: args.source.length,
          mime: args.mime,
          newForUser: true,
        }),
        dropRefs: async () => {},
      },
      store: {
        listProjects: async (_uid: string, opts: unknown) => ({
          projects: [{ id: PROJECT_ID, title: 'Demo', status: 'draft', rev: 3 }],
          next: null,
          opts,
        }),
        createProject: async (_uid: string, fields: unknown) => {
          calls.push({ fn: 'createProject', args: [fields] })
          return { id: PROJECT_ID, title: 'Created', status: 'draft', rev: 1 }
        },
        getProject: async () => ({ id: PROJECT_ID, title: 'Demo', status: 'draft', rev: 4 }),
        projectOwned: async () => true,
        projectView: async () => {
          pollCount += 1
          return {
            project: { id: PROJECT_ID, title: 'Demo', status: pollCount >= 2 ? 'done' : 'running', rev: pollCount },
            takes: [],
            assets: [],
          }
        },
        updateProject: async (_uid: string, _id: string, rev: number, fields: unknown) => {
          calls.push({ fn: 'updateProject', args: [rev, fields] })
          return { id: PROJECT_ID, rev: rev + 1, ...(fields as Record<string, unknown>) }
        },
        deleteProject: async () => {
          calls.push({ fn: 'deleteProject', args: [] })
        },
        transition: async (_uid: string, _id: string, action: string) => {
          calls.push({ fn: 'transition', args: [action] })
          return { id: PROJECT_ID, status: action }
        },
        addUploadAsset: async (_uid: string, _pid: string, data: Record<string, unknown>) => ({
          id: data.assetId,
          name: data.name,
          blobSha: data.blobSha,
          meta: { mime: data.mime, bytes: data.bytes },
        }),
        addUserTrack: async (_uid: string, data: Record<string, unknown>) => ({
          id: data.id,
          title: data.title,
          blobSha: data.blobSha,
        }),
      },
      workflowStore: {
        listTemplates: async () => ({ builtins: [{ id: TEMPLATE_ID, name: 'Starter' }], mine: [] }),
        saveTemplate: async (_uid: string, input: unknown) => ({ id: TEMPLATE_ID, ...(input as object) }),
        deleteTemplate: async () => {},
        getGraph: async () => ({ nodes: [{ id: NODE_ID, kind: 'gen_image', status: 'succeeded' }], edges: [] }),
        patchGraph: async (_uid: string, _pid: string, patch: unknown) => ({ ok: true, patch }),
        applyTemplate: async (_uid: string, _pid: string, tplId: string, replace: boolean) => ({
          tplId,
          replace,
          nodes: [],
        }),
        selectNodeTake: async (_uid: string, _pid: string, nid: string, tid: string) => ({
          nodeId: nid,
          takeId: tid,
        }),
      },
      orchestrator: {
        kick: (pid: string) => calls.push({ fn: 'kick', args: [pid] }),
        start: async () => calls.push({ fn: 'start', args: [] }),
        approve: async () => calls.push({ fn: 'approve', args: [] }),
        selectTake: async (_u: string, tid: string) => ({ projectId: PROJECT_ID, takeId: tid }),
        useVoiceForNarration: async (_u: string, aid: string) => ({ projectId: PROJECT_ID, assetId: aid }),
        createVoice: async (_u: string, _p: string, b: unknown) => {
          calls.push({ fn: 'createVoice', args: [b] })
          return { assetId: ASSET_ID }
        },
        creative: async (_u: string, _p: string, body: Record<string, unknown>, place: boolean) => {
          calls.push({ fn: place ? 'creativePlace' : 'creative', args: [body] })
          return { assetId: ASSET_ID }
        },
        generateFlow: async (_u: string, _p: string, body: Record<string, unknown>) => {
          calls.push({ fn: 'generateFlow', args: [body] })
          return { assetId: ASSET_ID }
        },
        applyFlow: async () => ({ takeId: TAKE_ID }),
        selectMusic: async () => ({ queued: true as const }),
        setMusicEdit: async (_u: string, _p: string, b: unknown) => b,
        requestExport: async () => ({ queued: true as const }),
        annotations: {
          create: async () => ({ id: ANN_ID }),
          update: async () => {},
          remove: async () => {},
          send: async () => {},
          apply: async () => {},
          reject: async () => {},
        },
      },
    } as unknown as StudioHttpDeps

    const handler = makeStudioInternalHandler({
      identityRepo: makeIdentityRepo(7),
      studio,
      lookupUserRole: async () => 'admin',
      pollStepMs: 50,
    })
    const srv = await startServer(handler)
    const authHdr = { Authorization: `Bearer ${VALID_TOKEN}` }
    const jsonHdr = { ...authHdr, 'Content-Type': 'application/json' }

    try {
      // Status
      const statusRes = await fetch(`${srv.baseUrl}/status`, { headers: authHdr })
      assert.equal(statusRes.status, 200)
      const statusJson = (await statusRes.json()) as { enabled: boolean; creative: { sound?: unknown }; nodeKinds: unknown[]; templates: { builtins: unknown[] } }
      assert.equal(statusJson.enabled, true)
      assert.deepEqual((statusJson as Record<string, unknown>).filmFeatures, {
        preview: true, revisions: true, candidates: true, review: true, works: true,
      })
      assert.deepEqual(statusJson.creative.sound, { voice: true })
      assert.ok(statusJson.nodeKinds.length >= 10)
      assert.equal(statusJson.templates.builtins.length, 1)

      // Long-poll GET /projects/:id?wait=2 transitions on 2nd poll
      const waitRes = await fetch(`${srv.baseUrl}/projects/${PROJECT_ID}?wait=2`, { headers: authHdr })
      assert.equal(waitRes.status, 200)
      const waitBody = (await waitRes.json()) as { project: { status: string }; workflow: { nodes: unknown[] } }
      assert.equal(waitBody.project.status, 'done')
      assert.equal(waitBody.workflow.nodes.length, 1)
      assert.ok(pollCount >= 2)

      // PATCH without expectedRev auto-reads current rev=4
      const patchRes = await fetch(`${srv.baseUrl}/projects/${PROJECT_ID}`, {
        method: 'PATCH',
        headers: jsonHdr,
        body: JSON.stringify({ title: 'Updated' }),
      })
      assert.equal(patchRes.status, 200)
      const updateCall = calls.find((c) => c.fn === 'updateProject')
      assert.equal(updateCall?.args[0], 4)

      // Lifecycle resume triggers orchestrator.kick
      const resumeRes = await fetch(`${srv.baseUrl}/projects/${PROJECT_ID}/resume`, {
        method: 'POST',
        headers: jsonHdr,
        body: '{}',
      })
      assert.equal(resumeRes.status, 200)
      assert.ok(calls.some((c) => c.fn === 'kick' && c.args[0] === PROJECT_ID))

      // Creative auto-fills requestId & confirmed:true
      const creativeRes = await fetch(`${srv.baseUrl}/projects/${PROJECT_ID}/creative`, {
        method: 'POST',
        headers: jsonHdr,
        body: JSON.stringify({ job: { kind: 'ambient', sound: 'rain', seconds: 4 } }),
      })
      assert.equal(creativeRes.status, 202)
      const creativeCall = calls.find((c) => c.fn === 'creative')
      const creativeArg = creativeCall?.args[0] as { requestId?: string; confirmed?: boolean }
      assert.equal(creativeArg.confirmed, true)
      assert.match(creativeArg.requestId ?? '', /^[0-9a-f-]{36}$/i)

      // Flow auto-fills requestId, sources, maxCredits
      const flowRes = await fetch(`${srv.baseUrl}/projects/${PROJECT_ID}/flow`, {
        method: 'POST',
        headers: jsonHdr,
        body: JSON.stringify({ mode: 't2i', prompt: 'fox', model: 'nano3', aspect: '16:9' }),
      })
      assert.equal(flowRes.status, 202)
      const flowArg = calls.find((c) => c.fn === 'generateFlow')?.args[0] as {
        requestId?: string
        sources?: unknown[]
        maxCredits?: number
      }
      assert.match(flowArg.requestId ?? '', /^[0-9a-f-]{36}$/i)
      assert.deepEqual(flowArg.sources, [])
      assert.equal(flowArg.maxCredits, 600)

      // Templates, workflow select-take, music search, music track upload, export, annotations
      assert.equal((await fetch(`${srv.baseUrl}/templates`, { headers: authHdr })).status, 200)
      assert.equal(
        (
          await fetch(`${srv.baseUrl}/projects/${PROJECT_ID}/workflow/nodes/${NODE_ID}/select-take`, {
            method: 'POST',
            headers: jsonHdr,
            body: JSON.stringify({ takeId: TAKE_ID }),
          })
        ).status,
        200,
      )
      assert.equal(
        (await fetch(`${srv.baseUrl}/music/search?text=piano`, { headers: authHdr })).status,
        200,
      )
      const mp3Res = await fetch(
        `${srv.baseUrl}/music/tracks?rights=own_or_licensed&title=MyTrack`,
        {
          method: 'POST',
          headers: { ...authHdr, 'Content-Type': 'audio/mpeg', 'Content-Length': String(MP3_BYTES.length) },
          body: MP3_BYTES,
        },
      )
      assert.equal(mp3Res.status, 201)
      assert.equal(
        (
          await fetch(`${srv.baseUrl}/projects/${PROJECT_ID}/export`, {
            method: 'POST',
            headers: jsonHdr,
            body: JSON.stringify({ resolution: '1080p', subtitles: 'burn' }),
          })
        ).status,
        202,
      )
      assert.equal(
        (
          await fetch(`${srv.baseUrl}/annotations/${ANN_ID}/apply`, {
            method: 'POST',
            headers: jsonHdr,
            body: '{}',
          })
        ).status,
        200,
      )

      // Upload valid PNG succeeds; spoofed PNG rejected with 415
      const okUpload = await fetch(`${srv.baseUrl}/projects/${PROJECT_ID}/uploads`, {
        method: 'POST',
        headers: {
          ...authHdr,
          'Content-Type': 'image/png',
          'Content-Length': String(PNG_BYTES.length),
          'X-Filename': encodeURIComponent('hero.png'),
        },
        body: PNG_BYTES,
      })
      assert.equal(okUpload.status, 201)
      const badUpload = await fetch(`${srv.baseUrl}/projects/${PROJECT_ID}/uploads`, {
        method: 'POST',
        headers: {
          ...authHdr,
          'Content-Type': 'image/png',
          'Content-Length': '5',
        },
        body: Buffer.from('notpn'),
      })
      assert.equal(badUpload.status, 415)

      // Blob download returns exact bytes + X-Content-SHA256
      const blobRes = await fetch(`${srv.baseUrl}/blobs/${blobSha}`, { headers: authHdr })
      assert.equal(blobRes.status, 200)
      assert.equal(blobRes.headers.get('content-type'), 'image/png')
      assert.equal(blobRes.headers.get('x-content-sha256'), blobSha)
      assert.deepEqual(Buffer.from(await blobRes.arrayBuffer()), PNG_BYTES)

      const missingBlob = await fetch(`${srv.baseUrl}/blobs/${'0'.repeat(64)}`, { headers: authHdr })
      assert.equal(missingBlob.status, 404)
    } finally {
      await srv.close()
    }
  })

  test('OCV5-1520: rejects unknown workflow patch keys, uses light fingerprint SQL for ?wait=, sets retryable:false on STUDIO_TOOL_OFF, and reports music-catalog empty count', async () => {
    let viewLoads = 0
    let fpPolls = 0
    const fakePool = {
      query: async (sql: string) => {
        if (sql.includes('FROM studio_music_catalog')) {
          return { rows: [{ n: 0 }], rowCount: 1 }
        }
        if (sql.includes('AS last_event_id')) {
          fpPolls += 1
          return {
            rows: [
              {
                status: fpPolls >= 3 ? 'done' : 'running',
                rev: fpPolls >= 3 ? 2 : 1,
                updated_at: '2026-12-21T00:00:00Z',
                last_event_id: String(fpPolls >= 3 ? 2 : 1),
                active_tasks: fpPolls >= 3 ? 0 : 1,
                active_nodes: 0,
                active_takes: 0,
              },
            ],
            rowCount: 1,
          }
        }
        return { rows: [], rowCount: 0 }
      },
    }
    const studio = {
      access: studioAccess({ OC_STUDIO_ENABLED: true, OC_STUDIO_ALLOWED_UIDS: [] }),
      pool: fakePool,
      providers: {
        describe: () => ({
          kinds: [
            {
              kind: 'music',
              state: 'ready',
              providers: [{ id: 'music-catalog', label: '免版权曲库', state: 'ready', models: [] }],
            },
          ],
        }),
      },
      store: {
        projectView: async () => {
          viewLoads += 1
          return {
            project: { id: PROJECT_ID, status: fpPolls >= 3 ? 'done' : 'running', rev: fpPolls >= 3 ? 2 : 1 },
            takes: [],
            assets: [],
          }
        },
      },
      workflowStore: {
        listTemplates: async () => ({ builtins: [], mine: [] }),
        getGraph: async () => ({ nodes: [], edges: [] }),
        patchGraph: async () => ({ ok: true }),
      },
    } as unknown as StudioHttpDeps

    const handler = makeStudioInternalHandler({
      identityRepo: makeIdentityRepo(7),
      studio,
      pool: fakePool as never,
      lookupUserRole: async () => 'admin',
      pollStepMs: 50,
    })
    const srv = await startServer(handler)
    const authHdr = { Authorization: `Bearer ${VALID_TOKEN}` }
    const jsonHdr = { ...authHdr, 'Content-Type': 'application/json' }

    try {
      // 1. Unknown top-level key in PATCH /workflow returns 400 INVALID_PATCH
      const badPatch = await fetch(`${srv.baseUrl}/projects/${PROJECT_ID}/workflow`, {
        method: 'PATCH',
        headers: jsonHdr,
        body: JSON.stringify({ updateNodes: [] }),
      })
      assert.equal(badPatch.status, 400)
      const badPatchJson = (await badPatch.json()) as { error: { code: string } }
      assert.equal(badPatchJson.error.code, 'INVALID_PATCH')

      // 2. STUDIO_TOOL_OFF emits retryable: false
      const toolOff = await fetch(`${srv.baseUrl}/projects/${PROJECT_ID}/creative`, {
        method: 'POST',
        headers: jsonHdr,
        body: JSON.stringify({ job: { kind: 'ambient', sound: 'rain', seconds: 3 } }),
      })
      assert.equal(toolOff.status, 503)
      const toolOffJson = (await toolOff.json()) as { error: { code: string; retryable?: boolean } }
      assert.equal(toolOffJson.error.code, 'STUDIO_TOOL_OFF')
      assert.equal(toolOffJson.error.retryable, false)

      // 3. GET /status annotates music-catalog trackCount & empty
      const statusRes = await fetch(`${srv.baseUrl}/status`, { headers: authHdr })
      assert.equal(statusRes.status, 200)
      const statusJson = (await statusRes.json()) as {
        providers: { kinds: Array<{ kind: string; providers: Array<{ id: string; trackCount?: number; empty?: boolean }> }> }
      }
      const catalog = statusJson.providers.kinds[0]!.providers[0]!
      assert.equal(catalog.trackCount, 0)
      assert.equal(catalog.empty, true)

      // 4. GET /projects/:id?wait=2 uses lightweight fingerprint SQL and only reloads full view once changed
      const waitRes = await fetch(`${srv.baseUrl}/projects/${PROJECT_ID}?wait=2`, { headers: authHdr })
      assert.equal(waitRes.status, 200)
      const waitJson = (await waitRes.json()) as { project: { status: string } }
      assert.equal(waitJson.project.status, 'done')
      assert.equal(fpPolls, 3, 'lightweight fingerprint polled across ticks')
      assert.equal(viewLoads, 2, 'full projectView loaded only at start and once on change')
    } finally {
      await srv.close()
    }
  })

  test('OCV5-1530: enrichCreativeCapabilities exposes local upscale fallback and ambient availability', () => {
    const localCap = enrichCreativeCapabilities(
      {
        creative: {
          allowed: () => true,
          capabilities: () => ({ engine: false, edge: false, sfx: false, upscale: false }),
          run: async () => ({ mime: 'audio/wav' }),
        },
        compose: {
          configured: () => true,
          prepare: async () => ({ inDir: '', outDir: '' }),
          run: async () => ({ outputs: [] }),
          cleanup: async () => {},
        },
      },
      '7',
    )
    assert.equal(localCap?.upscale, true)
    assert.equal(localCap?.upscaleMode, 'local')
    assert.equal(localCap?.ambient, true)

    const flowCap = enrichCreativeCapabilities(
      {
        creative: {
          allowed: () => true,
          capabilities: () => ({ engine: true, edge: true, sfx: false, upscale: true }),
          run: async () => ({ mime: 'audio/wav' }),
        },
      },
      '7',
    )
    assert.equal(flowCap?.upscale, true)
    assert.equal(flowCap?.upscaleMode, 'flow')
    assert.equal(flowCap?.localUpscaleFallback, undefined)
    assert.equal(flowCap?.ambient, true)

    const flowWithFallbackCap = enrichCreativeCapabilities(
      {
        creative: {
          allowed: () => true,
          capabilities: () => ({
            engine: false,
            edge: true,
            sfx: false,
            upscale: true,
            sharedUpscale: true,
          }),
          run: async () => ({ mime: 'audio/wav' }),
        },
        compose: {
          configured: () => true,
          prepare: async () => ({ inDir: '', outDir: '' }),
          run: async () => ({ outputs: [] }),
          cleanup: async () => {},
        },
      },
      '7',
    )
    assert.equal(flowWithFallbackCap?.upscale, true)
    assert.equal(flowWithFallbackCap?.upscaleMode, 'flow')
    assert.equal(flowWithFallbackCap?.localUpscaleFallback, true)
    assert.equal(flowWithFallbackCap?.sharedUpscale, true)

    const offCap = enrichCreativeCapabilities(
      {
        creative: {
          allowed: () => true,
          capabilities: () => ({ engine: false, edge: false, sfx: false, upscale: false }),
          run: async () => ({ mime: 'audio/wav' }),
        },
      },
      '7',
    )
    assert.equal(offCap?.upscale, false)
    assert.equal(offCap?.upscaleMode, 'off')
    assert.equal(offCap?.ambient, true)
  })
})
