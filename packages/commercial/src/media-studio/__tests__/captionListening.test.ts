import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Pool } from 'pg'
import { STUDIO_CODEX_DIRECTOR, type GrokRunInput } from '../../grok/visionProxy.js'
import type { StudioBlobStore } from '../blobs.js'
import { pcmWave } from '../orchestrator/creativeRunner.js'
import type { ExecuteDeps } from '../orchestrator/executeHelpers.js'
import { LeaseLostError } from '../orchestrator/lease.js'
import type { StudioTask } from '../queue.js'
import { captionSource, proofStudioCaptions } from '../workflow/captionListening.js'
import { editorListeningNotes } from '../workflow/codexCaptionProof.js'
import { describeAttachments, prepareDirectorReferences } from '../workflow/directorAttachments.js'
import type { WorkflowGraphView } from '../workflow/types.js'

const audio = { bytes: pcmWave(48000), mime: 'audio/wav', durationMs: 2000 }
const cues = [{ startSec: 0.1, endSec: 2, text: '欢迎来到从减' }]
const proof = { heard: true, listening: '语速平稳', edits: [{ index: 0, text: '欢迎来到从简' }],
  highlights: [{ index: 0, note: '保留开场' }] }

function fixture(options: { model?: string; lost?: boolean; unpriced?: boolean; body?: string; abort?: AbortController } = {}) {
  const task = { id: randomUUID(), projectId: randomUUID(), execRequestId: randomUUID(),
    payload: {}, kind: 'workflow_node', reservedCredits: 0n } as StudioTask
  let claimed = false
  const calls: GrokRunInput[] = []
  const db = {
    async connect() { return this },
    release() {},
    async query(sql: string, params: unknown[]) {
      if (sql.includes('lease_epoch')) return { rowCount: options.lost ? 0 : 1 }
      if (sql.startsWith('SELECT p.settings')) {
        assert.equal(params[1], '3')
        return { rows: claimed ? [] : [{ settings: { directorModel: options.model } }] }
      }
      if (sql.startsWith('SELECT settings')) return { rows: [{model: options.model}] }
      if (sql.startsWith('UPDATE studio_projects')) return { rowCount: 1 }
      if (sql.startsWith('UPDATE studio_tasks')) {
        assert.deepEqual(JSON.parse(String(params[2])), { captionProofStarted: true, providerId: 'grok' })
        claimed = true
        return { rowCount: 1 }
      }
      if (sql.includes('credit_ledger')) return { rows: [{ debited: '2' }] }
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return {}
      throw new Error('unexpected query')
    },
  }
  const deps = {
    pool: db, creative: { allowed: () => true, capabilities: () => ({engine:true}) },
    qa: { maxCost: async () => options.unpriced ? null : 5n },
    grok: async (input: GrokRunInput) => {
      calls.push(input)
      options.abort?.abort()
      return { text: options.body ?? JSON.stringify(proof), model: STUDIO_CODEX_DIRECTOR, requestId: input.requestId }
    },
  } as unknown as ExecuteDeps
  const run = (uid = '3') => proofStudioCaptions(deps, task, uid, audio, cues,
    options.abort?.signal ?? new AbortController().signal)
  return { task, run, calls }
}

test('workflow and creative tasks check the actual recording once, retaining timing and the original text', async () => {
  for (const kind of ['workflow_node', 'creative']) {
    const { task, run, calls } = fixture()
    task.kind = kind
    const result = await run()
    assert.deepEqual(result.cues, [{ ...cues[0], text: '欢迎来到从简' }])
    assert.equal(result.costCredits, 2n)
    assert.equal(result.captionProof.status, 'checked')
    assert.deepEqual(result.captionProof.originals, [{index: 0, text: '欢迎来到从减'}])
    assert.equal(calls[0]?.media?.audio?.data, audio.bytes.toString('base64'))
    assert.equal(calls[0]?.billTo, 'user')
    assert.equal(calls[0]?.model, STUDIO_CODEX_DIRECTOR)
    assert.equal(calls[0]?.requestId, task.execRequestId)
    assert.equal(task.reservedCredits, 5n)
    assert.equal((await run()).captionProof.status, 'skipped')
    assert.equal(calls.length, 1)
  }
})

test('no automatic alternate engine, unpriced request, cross-owner call or late write', async () => {
  for (const [options, uid] of [[{model:'kimi-k3'},'3'], [{unpriced:true},'3'], [{},'765']] as const) {
    const { run, calls } = fixture(options)
    assert.equal((await run(uid)).captionProof.status, 'skipped')
    assert.equal(calls.length, 0)
  }
  await assert.rejects(fixture({lost:true}).run(), LeaseLostError)
  await assert.rejects(fixture({abort:new AbortController()}).run(), {name:'AbortError'})
  const malformed = await fixture({body:'{"heard":false}'}).run()
  assert.equal(malformed.captionProof.status, 'unavailable')
  assert.deepEqual(malformed.cues, cues)
  assert.equal(malformed.costCredits, 2n)
})

test('editor consumes checked cues for this cut only, with times from the original track', () => {
  const graph = {
    nodes: [
      {id:'stt', kind:'proc_stt', activeTakeId:'v1', status:'succeeded', outputData:{cues, captionProof:{ ...proof, status:'checked' }}},
      {id:'source', activeTakeId:'v1', status:'succeeded'},
    ],
    edges: [
      {sourceNodeId:'source',targetNodeId:'stt',targetPort:'audio'},
      {sourceNodeId:'stt',targetNodeId:'cut',sourcePort:'cues',targetPort:'cues'},
    ],
  } as unknown as WorkflowGraphView
  assert.match(editorListeningNotes(graph, 'cut'), /"startSec":0.1,"endSec":2,"note":"保留开场"/)
  assert.equal(editorListeningNotes(graph, 'other'), '')
  graph.nodes[1]!.activeTakeId = 'v2'
  assert.equal(editorListeningNotes(graph, 'cut'), '')
  graph.nodes[1]!.activeTakeId = 'v1'
  graph.nodes[0]!.stale = true
  assert.equal(editorListeningNotes(graph, 'cut'), '')
})

test('director hears the current owned audio only, not prior references or another model', async t => {
  const dir = await mkdtemp(join(tmpdir(),'studio-director-speech-'))
  t.after(() => rm(dir,{recursive:true,force:true}))
  const path = join(dir,'speech.wav')
  await writeFile(path,audio.bytes)
  const id = randomUUID(), projectId = randomUUID()
  const pool = { query: async (_sql:string, params:string[]) => {
    assert.deepEqual(params,[projectId,'3',[id]])
    return {rows:[{id, name:'speech',mime:audio.mime,blob_sha:'a'.repeat(64)}]}
  }} as unknown as Pool
  const blobs = { open: async (u: bigint) => {
    assert.equal(u,3n)
    return {path, mime:audio.mime,bytes:audio.bytes.length}
  }} as unknown as StudioBlobStore
  const input = { pool, blobs, projectId, userId:'3', allowSpeech:true, directorModel:STUDIO_CODEX_DIRECTOR,
    references:[{key:'asset:'+id,assetId:id,kind:'audio',label:'speech'}] }
  const result = await prepareDirectorReferences(input,[])
  assert.equal(result.media?.audio?.data,audio.bytes.toString('base64'))
  assert.equal(result.speech?.assetId,id)
  assert.match(describeAttachments(result.references,true,undefined,result.speech), /"audioIncluded":true/)
  assert.equal((await prepareDirectorReferences({...input,references:[]},[],input.references)).media,undefined)
  assert.equal((await prepareDirectorReferences({...input,allowSpeech:false},[])).media,undefined)
  assert.equal((await prepareDirectorReferences({...input,directorModel:'kimi-k3'},[])).media,undefined)
  await assert.rejects(captionSource({ path, bytes:audio.bytes.length, mime:'video/mp4' },{},new AbortController().signal),
    {code:'INVALID_INPUT'})
})
