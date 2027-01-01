import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { composePayload } from '../media-studio/orchestrator/compose.js'
import { flowVideoAdapter } from '../media-studio/providers/adapters/flow.js'
import { WORKFLOW_NODE_SPECS } from '../media-studio/workflow/types.js'
import { clipDuration } from '../media-studio/workflow/visualRequest.js'

const cli = fileURLToPath(new URL('../../agent-sandbox/platform-runtime/bin/oc-studio.py', import.meta.url))
const models = flowVideoAdapter.models({})
const bytes = { source: Buffer.from('input'), previous: Buffer.from('old result'), current: Buffer.from('new result') }
const sha = (k: keyof typeof bytes) => createHash('sha256').update(bytes[k]).digest('hex')
const payloads = new Map((Object.keys(bytes) as (keyof typeof bytes)[]).map(k => [sha(k), bytes[k]]))
const run = {
  runId: 'now', orderedNodeIds: ['A', 'B'], queuedNodeIds: ['B'], immediateNodeIds: ['A'],
  waitingNodeIds: [], taskIds: ['task'], deliveryReceiptVersion: 1,
}

function view(status: string, runId = 'now', taskId = 'task') {
  const selected = status === 'succeeded' ? 'current' : 'previous'
  const blobSha = sha(selected)
  return {
    project: { id: 'p', status: 'draft' },
    workflow: { nodes: [
      { id: 'A', kind: 'source_asset', status: 'succeeded', outputData: {
        blobSha: sha('source'), deliveryReceipt: { runId: 'now', takeId: null, blobSha: sha('source') },
      } },
      { id: 'B', kind: 'gen_video', status, activeTakeId: selected, outputData: {
        blobSha, takeId: selected, deliveryReceipt: { runId, taskId, takeId: selected, blobSha },
      } },
      { id: 'other', status: 'running' },
    ] },
    takes: [{ id: selected, blobSha, status: 'succeeded' }],
  }
}

// Drive the installed script's actual HTTP client, parser, waits and filesystem.
// No provider is invoked. The real adapter range + DAG validator check the outgoing config.
async function harness(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'oc-studio-delivery-'))
  const state = {
    views: [] as unknown[], run: run as unknown, exportReply: {} as unknown, downloads: [] as string[], writes: [] as string[],
    configs: [] as Record<string, unknown>[], polls: 0,
  }
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.from(c))
    const path = req.url!.split('?')[0]!.replace('/internal/v3/studio', '')
    if (req.method !== 'GET') state.writes.push(path)
    if (path.startsWith('/blobs/')) {
      const key = path.slice('/blobs/'.length)
      state.downloads.push(key)
      const data = payloads.get(key)
      res.writeHead(data ? 200 : 404, { 'Content-Type': 'video/mp4' }).end(data)
      return
    }
    let body: unknown
    if (path === '/projects/p/export') {
      const input = JSON.parse(Buffer.concat(chunks).toString())
      body = input.deliveryReceiptVersion === 1 ? state.exportReply : { queued: true }
    } else if (path === '/projects/p/workflow/run') body = state.run
    else if (path === '/projects/p') {
      ++state.polls
      body = state.views.length > 1 ? state.views.shift() : state.views[0]
    } else if (path === '/status') {
      body = { enabled: true, providers: { kinds: [{ kind: 'video', providers: [{ id: 'flow-video', state: 'ready', models }] }] } }
    } else if (path === '/projects/p/workflow' && req.method === 'PATCH') {
      const patch = JSON.parse(Buffer.concat(chunks).toString())
      state.configs.push(patch.upsertNodes.at(-1).config)
      body = {}
    }
    res.writeHead(body ? 200 : 404, { 'Content-Type': 'application/json' }).end(JSON.stringify(body ?? {}))
  })
  t.after(async () => {
    server.close()
    await rm(dir, { recursive: true, force: true })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  assert.ok(addr && typeof addr === 'object')
  const baseURL = `http://127.0.0.1:${addr.port}`
  function invoke(...args: string[]) {
    return new Promise<{ code: number; json: Record<string, unknown> }>((resolve, reject) => {
      execFile('python3', ['-IB', cli, ...args, '--json'], {
        timeout: 12000,
        env: {
          PATH: process.env.PATH, HOME: dir, OC_STUDIO_OUT_DIR: dir,
          OPENCLAUDE_V3_MASTER_BASE_URL: baseURL,
          OPENCLAUDE_V3_CONTAINER_TOKEN: 'test',
        },
      }, (err, stdout, stderr) => {
        if (err && err.code !== 1) return reject(err)
        try {
          resolve({ code: err ? 1 : 0, json: JSON.parse(err ? stderr : stdout) })
        } catch (parseError) { reject(parseError) }
      })
    })
  }
  return { dir, state, invoke }
}

test('delivery: --node and --nodes both wait for all ordered targets, not unrelated nodes', async t => {
  const { dir, state, invoke } = await harness(t)
  for (const flag of ['--node', '--nodes']) {
    state.views = [view('queued'), view('succeeded')]
    state.polls = 0
    state.downloads = []
    const r = await invoke('workflow', 'run', 'p', '--mode', 'downstream', flag, 'A', '--download')
    assert.equal(r.code, 0, JSON.stringify(r.json))
    assert.equal(state.polls, 2)
    assert.deepEqual(state.downloads, [sha('source'), sha('current')])
    assert.equal(r.json.studioFinalSha256, undefined, 'a video shot is not a finished cut')
    const files = r.json.downloads as { path: string }[]
    assert.deepEqual(await readFile(files[1]!.path), bytes.current)
  }
})

test('delivery: failed, canceled, timeout and stale results never download the previous take', async t => {
  const { dir, state, invoke } = await harness(t)
  for (const status of ['failed', 'canceled', 'running']) {
    state.views = [view(status)]
    const r = await invoke('wait', 'p', '--node', 'B', '--timeout', '0', '--download')
    assert.equal(r.code, 1, status)
    assert.equal(r.json.code, status === 'running' ? 'STUDIO_WAIT_TIMEOUT' : 'STUDIO_NODE_FAILED')
  }
  const stale = view('succeeded')
  Object.assign(stale.workflow.nodes[1]!, { stale: true })
  state.views = [stale]
  assert.equal((await invoke('wait', 'p', '--node', 'B', '--download')).code, 1)
  assert.deepEqual(state.downloads, [])
  assert.deepEqual(await readdir(dir), [])
  state.views = [view('failed')]
  assert.equal((await invoke('inspect', 'p')).code, 0)
  assert.equal((await invoke('download', sha('previous'))).code, 0)
})

test('delivery: no partial downloads on error, missing or mismatched receipt; clean dirty-run does nothing', async t => {
  const { state, invoke } = await harness(t)
  const reselect = view('succeeded')
  reselect.workflow.nodes[1]!.activeTakeId = 'different'
  const unbound = view('succeeded')
  Reflect.deleteProperty(unbound.workflow.nodes[1]!.outputData!, 'deliveryReceipt')
  const changed = view('succeeded')
  changed.workflow.nodes[1]!.outputData!.blobSha = sha('previous')
  for (const v of [view('failed'), view('succeeded', 'other', 'different-task'), reselect, unbound, changed]) {
    state.views = [v]
    const r = await invoke('workflow', 'run', 'p', '--mode', 'downstream', '--node', 'A', '--download')
    assert.equal(r.code, 1)
    assert.deepEqual(state.downloads, [])
  }
  state.run = { ...run, orderedNodeIds: [], immediateNodeIds: [], queuedNodeIds: [], taskIds: [] }
  state.views = [view('succeeded')]
  const r = await invoke('workflow', 'run', 'p', '--mode', 'dirty', '--node', 'A', '--download')
  assert.equal(r.code, 0)
  assert.deepEqual(state.downloads, [])
})

test('delivery: active task reuse binds to the exact task; wait --run-id verifies explicitly', async t => {
  const { state, invoke } = await harness(t)
  state.views = [view('succeeded', 'deduped', 'task')]
  const r = await invoke('workflow', 'run', 'p', '--mode', 'downstream', '--node', 'A', '--download')
  assert.equal(r.code, 0, JSON.stringify(r.json))
  assert.deepEqual(state.downloads, [sha('source'), sha('current')])
  state.downloads = []
  assert.equal((await invoke('wait', 'p', '--node', 'B', '--run-id', 'other', '--download')).code, 1)
  assert.deepEqual(state.downloads, [])
  assert.equal((await invoke('wait', 'p', '--node', 'B', '--run-id', 'deduped', '--download')).code, 0)
  assert.deepEqual(state.downloads, [sha('current')])
})

test('delivery: video leaves omitted duration to the actual model and rejects invalid explicit values before writes', async t => {
  const { state, invoke } = await harness(t)
  const video = (id: string, ...args: string[]) => invoke('video', 'clip', '--project', 'p', '--model', id, ...args)
  const invalid = await video('veo-lite', '--duration', '5')
  assert.equal(invalid.code, 1)
  assert.deepEqual(state.writes, [])
  const automatic = await invoke('video', 'clip', '--project', 'p')
  assert.equal(automatic.code, 0)
  const autoConfig = state.configs.at(-1)!
  assert.equal(autoConfig.durationSec, null)
  assert.equal(autoConfig.model, undefined)
  assert.equal(clipDuration(autoConfig.durationSec, models.find(m => m.isDefault)), 5)
  assert.equal(clipDuration(autoConfig.durationSec, models.find(m => m.id === 'veo-lite')), 6)
  for (const id of ['veo-lite', 'omni-1.2-flash']) {
    const model = models.find(m => m.id === id)!
    for (const duration of id === 'veo-lite' ? [undefined, 4, 6, 8] : [undefined, 5]) {
      const r = await video(id, ...(duration ? ['--duration', String(duration)] : []))
      assert.equal(r.code, 0, JSON.stringify(r.json))
      const cfg = { ...WORKFLOW_NODE_SPECS.gen_video.defaultConfig, ...state.configs.at(-1)! }
      assert.equal(clipDuration(cfg.durationSec, model), duration ?? (id === 'veo-lite' ? 6 : 5))
    }
  }
})

test('delivery: exports bind to the acknowledged film or original compose request, never the latest prior film', async t => {
  const { state, invoke } = await harness(t)
  const old = { id: 'old', ownerKind: 'final', status: 'succeeded', blobSha: sha('previous'), final: { exportId: 'before' } }
  const film = { ...old, id: 'new', blobSha: sha('current'), final: { exportId: 'first' } }
  const runExport = () => invoke('export', 'p', '--download', '--timeout', '5')
  state.exportReply = { reused: true, takeId: film.id }
  state.views = [{ takes: [old, film] }]
  assert.equal((await runExport()).code, 0)
  assert.deepEqual(state.downloads, [sha('current')])
  state.downloads = []
  const first = composePayload({ id: 'first', payload: { reason: 'export' } })
  const retry = composePayload({ id: 'retry', payload: { ...first } })
  assert.equal(retry.exportId, 'first')
  state.exportReply = { queued: true, exportId: first.exportId }
  state.views = [{ takes: [old] }, { takes: [old, film] }]
  assert.equal((await runExport()).code, 0)
  assert.deepEqual(state.downloads, [sha('current')])
  state.downloads = []
  state.views = [{ takes: [old, { ...film, status: 'failed' }] }]
  assert.equal((await runExport()).code, 1)
  state.exportReply = { queued: true }
  state.views = [{ takes: [old] }]
  assert.equal((await runExport()).code, 1)
  assert.deepEqual(state.downloads, [])
})

test('delivery: DAG export waits for its cut, not an unrelated completed take', async t => {
  const { state, invoke } = await harness(t)
  const cut = (status: string, runId = 'now') => {
    const v = view(status, runId)
    const b = v.workflow.nodes[1]!
    b.kind = 'compose_cut'
    Object.assign(b.outputData!, { resolution: '1080p', subtitles: 'burn', qa: { passed: true } })
    return { ...v, takes: [{ id: 'old', ownerKind: 'final', status: 'succeeded', blobSha: sha('previous') }] }
  }
  state.exportReply = { queued: true, nodeId: 'B', runId: 'now' }
  state.views = [cut('queued'), cut('succeeded')]
  const exported = await invoke('export', 'p', '--download')
  assert.equal(exported.code, 0)
  assert.equal(exported.json.studioFinalSha256, sha('current'))
  assert.deepEqual(state.downloads, [sha('current')])
  state.downloads = []
  for (const bad of [cut('failed'), cut('succeeded', 'another')]) {
    state.views = [bad]
    assert.equal((await invoke('export', 'p', '--download')).code, 1)
  }
  assert.deepEqual(state.downloads, [])
})

test('delivery: a pinned branch or revision cannot be fulfilled by a different cached film', async t => {
  const { state, invoke } = await harness(t)
  const node = '23232323-2323-4323-8323-232323232323'
  const revision = '34343434-3434-4434-8434-343434343434'
  const request = () => invoke('export', 'p', '--compose-node', node, '--revision', revision, '--download')
  state.exportReply = { queued: true, nodeId: 'B', runId: 'now' }
  assert.equal((await request()).code, 1)
  const selected = view('succeeded')
  const cut = selected.workflow.nodes[1]!
  cut.id = node
  cut.kind = 'compose_cut'
  Object.assign(cut.outputData!, { resolution: '1080p', subtitles: 'burn', revisionId: 'other' })
  state.exportReply = { queued: true, nodeId: node, runId: 'now' }
  state.views = [selected]
  assert.equal((await request()).code, 1)
  assert.deepEqual(state.downloads, [])
  Object.assign(cut.outputData!, { revisionId: revision })
  const done = await request()
  assert.equal(done.code, 0, JSON.stringify(done.json))
  assert.deepEqual(state.downloads, [sha('current')])
})

test('delivery: exact cached export keeps the requested revision and compose identity', async t => {
  const { state, invoke } = await harness(t)
  const nodeId = '23232323-2323-4323-8323-232323232323'
  const revisionId = '34343434-3434-4434-8434-343434343434'
  const request = () => invoke('export', 'p', '--compose-node', nodeId, '--revision', revisionId, '--download')
  const film = { id: 'picked', ownerKind: 'final', status: 'succeeded', blobSha: sha('current') }
  state.views = [{ project: { id: 'p', status: 'done' }, takes: [film] }]
  state.exportReply = { reused: true, takeId: film.id }
  assert.equal((await request()).code, 1, 'an unbound receipt cannot prove the revision')
  assert.deepEqual(state.downloads, [])
  state.exportReply = { reused: true, takeId: film.id, nodeId, revisionId }
  const done = await request()
  assert.equal(done.code, 0, JSON.stringify(done.json))
  assert.deepEqual(state.downloads, [sha('current')])
})
