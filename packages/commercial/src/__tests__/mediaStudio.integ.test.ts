/**
 * OCV5-591 A1 media studio on real Postgres (0324_media_studio).
 *
 *   1. projects are user-scoped: another user's project is not found; optimistic rev; brief only
 *      while draft; budget never below spent + reserved; pause/resume/cancel; cancel and delete
 *      cancel queued tasks.
 *   2. queue: idempotent enqueue; concurrent claims are disjoint; an expired lease is re-claimed with
 *      a new epoch and the stale owner's CAS matches nothing; Muse affinity waits for an online
 *      bridge until its deadline, then any worker claims it for failover only.
 *   3. blobs: content stored once, counted once on 'site' and once per referencing user; user / site
 *      / disk-floor quota refuse without leaking a hold; an oversize stream aborts cleanly; dropRefs
 *      gives bytes back; gc removes unreferenced content and expired holds.
 *   4. the GC tick purges projects soft-deleted more than 7 days ago with their refs.
 *   5. (0329) catalog audio and licence evidence are site-owned and kept while listed; licence rules
 *      and the user-track rights statement are enforced by the schema.
 */
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, beforeEach, describe, test } from 'node:test'

import { closePool, createPool, getPool, resetPool, setPoolOverride } from '../db/index.js'
import { configRegistry } from '../configRegistry/index.js'
import { runMigrations } from '../db/migrate.js'
import { query } from '../db/queries.js'
import {
  StudioBlobStore,
  StudioBlobTooLargeError,
  StudioQuotaError,
} from '../media-studio/blobs.js'
import { runStudioGc } from '../media-studio/gc.js'
import { importCatalogEntries, parseCatalogManifest } from '../media-studio/music/catalogImport.js'
import {
  claimStudioTasks,
  enqueueStudioTask,
  finishStudioTask,
  renewStudioTask,
  retryStudioTask,
} from '../media-studio/queue.js'
import { StudioStore } from '../media-studio/store.js'
import { enqueueWorkflowRun } from '../media-studio/workflow/runner.js'
import { StudioWorkflowStore } from '../media-studio/workflow/store.js'
import { prepareDirectorReferences } from '../media-studio/workflow/directorAttachments.js'
import { resetTestSchemaForTest } from './helpers/db.js'

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://test:test@127.0.0.1:55432/openclaude_test'
const REQUIRE_TEST_DB = process.env.CI === 'true' || process.env.REQUIRE_TEST_DB === '1'

let pgAvailable = false

async function probe(): Promise<boolean> {
  const p = createPool({ connectionString: TEST_DB_URL, max: 2, connectionTimeoutMillis: 1500 })
  try {
    await p.query('SELECT 1')
    await p.end()
    return true
  } catch {
    try {
      await p.end()
    } catch {
      /* ignore */
    }
    return false
  }
}

before(async () => {
  pgAvailable = await probe()
  if (!pgAvailable) {
    if (REQUIRE_TEST_DB) throw new Error(`test Postgres unavailable at ${TEST_DB_URL}`)
    return
  }
  await resetPool()
  setPoolOverride(createPool({ connectionString: TEST_DB_URL, max: 10 }))
  await resetTestSchemaForTest()
  await runMigrations()
})

after(async () => {
  if (pgAvailable) {
    try {
      await resetTestSchemaForTest()
    } catch {
      /* ignore */
    }
    await closePool()
  }
})

beforeEach(async () => {
  if (!pgAvailable) return
  await query(
    'TRUNCATE TABLE studio_projects, studio_blob_refs, studio_blobs, studio_quota, studio_quota_holds, users RESTART IDENTITY CASCADE',
  )
})

const skip = (t: { skip: (m: string) => void }) => {
  if (!pgAvailable) {
    t.skip('no Postgres test fixture')
    return true
  }
  return false
}

async function user(): Promise<string> {
  const r = await query<{ id: string }>(
    `INSERT INTO users(email, password_hash, email_verified, credits)
     VALUES ($1, 'x', TRUE, 0) RETURNING id::text AS id`,
    [`s${randomUUID().slice(0, 8)}@t.local`],
  )
  return r.rows[0]!.id
}

async function bytesSource(...parts: string[]): Promise<AsyncIterable<Uint8Array>> {
  return (async function* () {
    for (const p of parts) yield Buffer.from(p)
  })()
}

function blobStore(
  root: string,
  over: Partial<ConstructorParameters<typeof StudioBlobStore>[0]> = {},
) {
  return new StudioBlobStore({
    pool: getPool(),
    root,
    freeBytes: async () => 100n * 1024n ** 3n,
    ...over,
  })
}

async function quota(scope: string): Promise<number> {
  const r = await query<{ used: string }>(
    'SELECT used_bytes::text AS used FROM studio_quota WHERE scope=$1',
    [scope],
  )
  return Number(r.rows[0]?.used ?? 0)
}

async function liveHolds(): Promise<number> {
  const r = await query<{ n: string }>('SELECT COUNT(*)::text AS n FROM studio_quota_holds')
  return Number(r.rows[0]!.n)
}

describe('media studio store (0324)', () => {
  test('external master: atomic import, pin CAS, replay protection, cut restore and version history', async (t) => {
    if (skip(t)) return
    const store = new StudioStore(getPool())
    const workflow = new StudioWorkflowStore(getPool())
    const uid = await user()
    const p = await store.createProject(uid, {})
    const unrelated = await store.createProject(uid, {})
    const root = await mkdtemp(path.join(tmpdir(), 'oc-studio-master-'))
    try {
      const blobs = blobStore(root)
      async function upload(name: string, mime = 'video/mp4', projectId = p.id) {
        const id = randomUUID()
        const source = Buffer.from(name)
        const result = await blobs.put({ userId: BigInt(uid), mime, source, maxBytes: source.length,
          ref: { kind: 'upload', id } })
        await store.addUploadAsset(uid, projectId, { assetId: id, blobSha: result.sha, name, mime, bytes: source.length })
        return { id, sha: result.sha }
      }
      const film = await upload('1080p')
      const preview = await upload('720p')
      const foreign = await upload('unrelated', 'video/mp4', unrelated.id)
      const mix = await upload('mix', 'audio/wav')
      const shot = await upload('shot')
      const nodeId = randomUUID()
      const takeId = randomUUID()
      await query(
        `INSERT INTO studio_takes(id,project_id,owner_kind,owner_id,version,provider,op,status,blob_sha)
         VALUES ($1,$2,'bible',$3,1,'test','video.generate','succeeded',$4)`, [takeId, p.id, nodeId, shot.sha])
      await workflow.patchGraph(uid, p.id, {
        upsertNodes: [{ id: nodeId, kind: 'gen_video', activeTakeId: takeId }],
      })
      const clip = { id: 's1', label: 'shot', nodeId, inSec: 0, outSec: 2, durationSec: 3 }
      const track = { id: 'a', label: 'mix', assetId: mix.id, kind: 'voice' as const, gain: 1, startSec: 0, durationSec: 2 }
      const captionTrack = { cues: [{ startSec: 0.1, endSec: 1, text: '回家' }] }
      const input = { importMaster: { masterAssetId: film.id, previewAssetId: preview.id, pinPreviousTakeId: null },
        timeline: { clips: [clip], audioTracks: [track], captionTrack, resolution: 'vertical' as const,
          subtitles: 'burn' as const, keepVideoAudio: false }, expectedRevisionId: null }
      const before = await quota('u:' + uid)
      await assert.rejects(workflow.patchGraph(uid, p.id, { ...input, importMaster: { masterAssetId: foreign.id } }),
        { code: 'INVALID_PATCH' })
      const saved = await workflow.patchGraph(uid, p.id, input, undefined, 'agent')
      const pin = saved.finalDelivery
      assert.ok(pin && saved.timeline.revisionId)
      assert.equal(pin.blobSha, film.sha)
      assert.equal(pin.previewSha, preview.sha)
      assert.equal(saved.timeline.clips[0]?.takeId, takeId)
      assert.equal(saved.timeline.audioTracks.length, 1)
      assert.deepEqual(saved.timeline.captionTrack, captionTrack)
      assert.equal(saved.timeline.composeNodeId, pin.composeNodeId)
      assert.equal((await store.getProject(uid, p.id))?.status, 'done')
      assert.equal(await quota('u:' + uid), before)
      const conflict = { code: 'STUDIO_REVISION_CHANGED' }
      await assert.rejects(workflow.patchGraph(uid, p.id, input), conflict)
      await assert.rejects(workflow.patchGraph(uid, p.id, { ...input, expectedRevisionId: pin.revisionId }), conflict)
      const current = await workflow.getGraph(uid, p.id)
      assert.equal(current.nodes.length, 3, 'failed pin rolled back branch creation')
      assert.equal(current.cutHistory?.length, 1)
      const edited = await workflow.patchGraph(uid, p.id, {
        timeline: { ...saved.timeline, clips: [{ ...saved.timeline.clips[0]!, outSec: 1.5 }] },
        expectedRevisionId: pin.revisionId,
      })
      const restored = await workflow.patchGraph(uid, p.id, {
        restoreRevisionId: pin.revisionId, expectedRevisionId: edited.timeline.revisionId,
      })
      assert.equal(restored.cutHistory?.length, 3)
      assert.deepEqual(restored.timeline.clips, saved.timeline.clips)
      assert.deepEqual(restored.timeline.audioTracks, saved.timeline.audioTracks)
      assert.deepEqual(restored.timeline.captionTrack, captionTrack)
      const versions = await workflow.listNodeTakes(uid, p.id, pin.composeNodeId)
      assert.equal(versions.takes[0]?.id, pin.takeId)
      assert.deepEqual((await store.getProject(uid, p.id))?.settings.finalDelivery, pin)
      const refs = await query<{ sha256: string }>(
        "SELECT sha256 FROM studio_blob_refs WHERE ref_kind='final' AND user_id=$1 AND ref_id=$2", [uid, pin.takeId])
      assert.deepEqual(new Set(refs.rows.map(r => r.sha256)), new Set([film.sha, preview.sha]))
      assert.deepEqual(await readFile((await blobs.open(BigInt(uid), pin.blobSha))!.path), Buffer.from('1080p'))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('OCV5-1581: director references and complete paged node videos are scoped to the owning project', async (t) => {
    if (skip(t)) return
    const store = new StudioStore(getPool())
    const workflow = new StudioWorkflowStore(getPool())
    const uid = await user()
    const other = await user()
    const p = await store.createProject(uid, {})
    const id = randomUUID()
    const shot = randomUUID()
    const root = await mkdtemp(path.join(tmpdir(), 'oc-studio-director-'))
    try {
      const blobs = blobStore(root)
      const assetId = randomUUID()
      const result = await blobs.put({ userId: BigInt(uid), mime: 'audio/wav', source: Buffer.from('sample'),
        maxBytes: 80, ref: { kind: 'upload', id: assetId } })
      await store.addUploadAsset(uid, p.id, { assetId, blobSha: result.sha, name: '现场声.wav', mime: 'audio/wav', bytes: 6 })
      const attached = { pool: getPool(), projectId: p.id, userId: uid, blobs,
        references: [{ assetId, key: 'attachment', label: 'override', kind: 'image' }] }
      assert.equal((await workflow.getGraph(uid, p.id)).nodes.length, 0, 'upload should not materialize a video pipeline')
      const prepared = await prepareDirectorReferences(attached, [])
      assert.equal(prepared.references[0]?.kind, 'audio')
      assert.equal(prepared.references[0]?.label, '现场声.wav')
      await assert.rejects(prepareDirectorReferences({ ...attached, userId: other }, []), { code: 'STUDIO_DIRECTOR_ATTACHMENT' })
      const otherProject = await store.createProject(uid, {})
      await assert.rejects(prepareDirectorReferences({ ...attached, projectId: otherProject.id }, []), { code: 'STUDIO_DIRECTOR_ATTACHMENT' })
      await workflow.patchGraph(uid, p.id, {
        upsertNodes: [{ id, kind: 'gen_video', label: '分镜视频', config: { shotId: shot } }],
      })
      await query(
        `INSERT INTO studio_takes(id,project_id,owner_kind,owner_id,version,provider,model,op,status,blob_sha)
         SELECT gen_random_uuid(),$1,'bible',$2,n,'flow-video','omni-1.2-flash','video.from_text','succeeded',repeat('a',64)
           FROM generate_series(1,53) n`, [p.id, id],
      )
      await query(
        `INSERT INTO studio_takes(id,project_id,owner_kind,owner_id,version,provider,model,op,status,blob_sha) VALUES
         (gen_random_uuid(),$1,'shot_frame',$2,1,'flow-image','nano3','image.generate','succeeded',repeat('b',64)),
         (gen_random_uuid(),$1,'shot_video',$2,1,'flow-video','veo-lite','video.from_image','succeeded',repeat('c',64)),
         (gen_random_uuid(),$1,'bible',$3,54,'flow-video','veo-lite','video.from_image','failed',NULL)`,
        [p.id, shot, id],
      )
      const old = (await query<{ id: string }>(
        'SELECT id FROM studio_takes WHERE owner_id=$1 AND version=3', [id],
      )).rows[0]!.id
      const otherMedium = (await query<{ id: string }>(
        "SELECT id FROM studio_takes WHERE owner_id=$1 AND owner_kind='shot_frame'", [shot],
      )).rows[0]!.id
      await assert.rejects(workflow.selectNodeTake(uid, p.id, id, otherMedium), { code: 'STUDIO_WORKFLOW_INVALID' })
      await workflow.selectNodeTake(uid, p.id, id, old)
      const first = await workflow.listNodeTakes(uid, p.id, id)
      assert.ok(first.takes.some(take => take.id === old), 'active v3 should not default to v53')
      assert.equal(first.takes.length, 48)
      assert.ok(first.next)
      const second = await workflow.listNodeTakes(uid, p.id, id, first.next)
      assert.equal(second.next, null)
      const all = [...first.takes, ...second.takes]
      assert.equal(all.length, 54)
      assert.equal(new Set(all.map(r => r.id)).size, 54)
      assert.ok(all.every(r => !('inputs' in r) && !('meta' in r) && !('prompt' in r)))
      assert.equal((await workflow.listNodeTakes(other, p.id, id)).takes.length, 0)
      assert.equal((await workflow.listNodeTakes(uid, otherProject.id, id)).takes.length, 0)
      await assert.rejects(workflow.listNodeTakes(uid, p.id, id, 'bad-cursor'), { code: 'STUDIO_WORKFLOW_INVALID' })

      const [base, ref, edit] = [randomUUID(), randomUUID(), randomUUID()] as const
      const links = [randomUUID(), randomUUID()].sort().reverse()
      await workflow.patchGraph(uid, p.id, {
        upsertNodes: [{ id: base, kind: 'source_asset' }, { id: ref, kind: 'source_asset' },
          { id: edit, kind: 'gen_image', config: { mode: 'edit' } }],
        upsertEdges: [base, ref].map((sourceNodeId, i) => ({
          id: links[i], sourceNodeId, sourcePort: 'image', targetNodeId: edit, targetPort: 'image',
        })),
      })
      const reloaded = await workflow.getGraph(uid, p.id)
      assert.deepEqual(reloaded.edges.map(e => e.sourceNodeId), [base, ref], 'edit original must precede style references')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('projects are user-scoped with optimistic edits and status rules', async (t) => {
    if (skip(t)) return
    const store = new StudioStore(getPool())
    const a = await user()
    const b = await user()
    const p = await store.createProject(a, {
      title: ' Lighthouse ',
      brief: 'storm at dusk',
      targetSec: 15,
    })
    assert.equal(p.title, 'Lighthouse')
    assert.equal(p.status, 'draft')
    assert.equal(p.budgetCredits, '2000')
    assert.equal(await store.getProject(b, p.id), null)
    assert.equal(await store.projectView(b, p.id), null)
    await assert.rejects(store.updateProject(b, p.id, p.rev, { title: 'x' }), { status: 404 })
    await assert.rejects(store.updateProject(a, p.id, p.rev + 1, { title: 'x' }), {
      status: 409,
      code: 'STUDIO_REV_CONFLICT',
    })
    const edited = await store.updateProject(a, p.id, p.rev, {
      brief: 'calm sea',
      budgetCredits: 900,
    })
    assert.equal(edited.brief, 'calm sea')
    assert.equal(edited.rev, p.rev + 1)
    await assert.rejects(store.updateProject(a, p.id, edited.rev, { aspect: '4:3' }), {
      status: 400,
    })

    await query(
      "UPDATE studio_projects SET status='running', spent_credits=500, reserved_credits=300 WHERE id=$1",
      [p.id],
    )
    const running = (await store.getProject(a, p.id))!
    await assert.rejects(store.updateProject(a, p.id, running.rev, { brief: 'late' }), {
      code: 'STUDIO_NOT_DRAFT',
    })
    // OCV5-1601: budgetCredits has no upper ceiling and is not rejected when below spent+reserved;
    // only non-negative safe integers are validated.
    await assert.rejects(store.updateProject(a, p.id, running.rev, { budgetCredits: -1 }), {
      status: 400,
    })
    await assert.rejects(
      store.updateProject(a, p.id, running.rev, { budgetCredits: Number.MAX_SAFE_INTEGER + 1 }),
      { status: 400 },
    )
    const belowSpent = await store.updateProject(a, p.id, running.rev, { budgetCredits: 700 })
    assert.equal(belowSpent.budgetCredits, '700')
    const uncapped = await store.updateProject(a, p.id, belowSpent.rev, { budgetCredits: 500_000 })
    assert.equal(uncapped.budgetCredits, '500000')

    const queued = await enqueueStudioTask(getPool(), {
      projectId: p.id,
      kind: 'shot.frame',
      idempotencyKey: `${p.id}:f1`,
    })
    assert.equal((await store.transition(a, p.id, 'pause')).status, 'paused')
    assert.equal((await store.transition(a, p.id, 'resume')).status, 'running')
    await assert.rejects(store.transition(a, p.id, 'resume'), { code: 'STUDIO_BAD_TRANSITION' })
    assert.equal((await store.transition(a, p.id, 'cancel')).status, 'canceled')
    const task = await query<{ status: string }>('SELECT status FROM studio_tasks WHERE id=$1', [
      queued.id,
    ])
    assert.equal(task.rows[0]!.status, 'canceled')

    await store.deleteProject(a, p.id)
    assert.equal((await store.listProjects(a)).projects.length, 0)
    await assert.rejects(store.deleteProject(a, p.id), { status: 404 })
    const events = await query<{ type: string }>(
      'SELECT type FROM studio_events WHERE project_id=$1 ORDER BY id',
      [p.id],
    )
    assert.deepEqual(
      events.rows.map((e) => e.type),
      [
        'project.created',
        'project.updated',
        'project.updated',
        'project.updated',
        'project.paused',
        'project.resumed',
        'project.canceled',
        'project.deleted',
      ],
    )
  })

  test('credit_ledger accepts the media_studio reason', async (t) => {
    if (skip(t)) return
    const def = await query<{ d: string }>(
      "SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname='credit_ledger_reason_check'",
    )
    assert.match(def.rows[0]!.d, /'media_studio'/)
    assert.match(def.rows[0]!.d, /'muse_media'/)
  })

  test('film list: a previous export remains playable during work; covers and duration require owned media', async (t) => {
    if (skip(t)) return
    const store = new StudioStore(getPool())
    const uid = await user()
    const other = await user()
    const project = await store.createProject(uid, { targetSec: 30 })
    const video = randomUUID()
    const image = randomUUID()
    const root = await mkdtemp(path.join(tmpdir(), 'oc-studio-film-list-'))
    try {
      const blobs = blobStore(root)
      const poster = await blobs.put({
        userId: BigInt(uid), mime: 'image/png', source: Buffer.from('poster'), maxBytes: 80,
        ref: { kind: 'take', id: image },
      })
      const film = await blobs.put({
        userId: BigInt(uid), mime: 'video/mp4', source: Buffer.from('film'), maxBytes: 80,
        ref: { kind: 'final', id: video },
      })
      await query(
        `INSERT INTO studio_workflow_nodes(id, project_id, kind, status, stale) VALUES
          (gen_random_uuid(),$1,'gen_video','succeeded',FALSE),
          (gen_random_uuid(),$1,'gen_video','running',FALSE),
          (gen_random_uuid(),$1,'gen_video','failed',FALSE),
          (gen_random_uuid(),$1,'compose_cut','succeeded',TRUE)`,
        [project.id],
      )
      await query(
        `INSERT INTO studio_takes(id,project_id,owner_kind,owner_id,version,provider,op,status,blob_sha,meta,created_at)
         VALUES
          ($2,$1,'bible',gen_random_uuid(),1,'test','image.generate','succeeded',$3,'{}',now()),
          ($4,$1,'final',$1,1,'test','compose','succeeded',$5,'{"durationMs":30000,"qa":{"durationSec":12.25}}',now()),
          (gen_random_uuid(),$1,'final',$1,2,'test','compose','succeeded',$5,'{"detached":true}',now()+interval '1 second')`,
        [project.id, image, poster.sha, video, film.sha],
      )
      const page = await store.listProjects(uid)
      assert.equal(page.projects[0]?.status, 'draft')
      assert.deepEqual(page.projects[0]?.summary, {
        shotCount: 3, readyCount: 1, running: 1, failed: 1, stale: true,
        filmTakeId: video, version: 1, durationMs: 12250, coverSha: poster.sha,
      })
      assert.deepEqual((await store.listProjects(other)).projects, [])
      // Stale take metadata is not authority: the files still exist but are no longer ours.
      await query('UPDATE studio_blob_refs SET user_id=$2 WHERE user_id=$1', [uid, other])
      const revoked = (await store.listProjects(uid)).projects[0]!.summary!
      assert.equal(revoked.coverSha, null)
      assert.equal(revoked.filmTakeId, null)
      assert.equal(revoked.durationMs, null)
      assert.deepEqual((await store.listProjects(other)).projects, [])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('legacy films: read-only projection, first edit, concurrent CAS and immutable restore', async (t) => {
    if (skip(t)) return
    const store = new StudioStore(getPool())
    const workflow = new StudioWorkflowStore(getPool())
    const uid = await user()
    const p = await store.createProject(uid, { brief: '17 shots, 3 lines' })
    const take = randomUUID()
    await query(
      `INSERT INTO studio_shots(id, project_id, ordinal, status, active_take_id)
       SELECT gen_random_uuid(), $1, n, CASE WHEN n=16 THEN 'ready' ELSE 'planned' END,
              CASE WHEN n=16 THEN $2::uuid END FROM generate_series(0,16) n`,
      [p.id, take],
    )
    await query(
      `INSERT INTO studio_lines(id,project_id,shot_id,ordinal,text)
       SELECT gen_random_uuid(), project_id, id, ordinal, 'line ' || ordinal FROM studio_shots
       WHERE project_id=$1 AND ordinal IN (0,8,16)`, [p.id],
    )
    await query(
      `INSERT INTO studio_takes(id,project_id,owner_kind,owner_id,version,provider,op,status,blob_sha)
       SELECT $2,project_id,'shot_video',id,1,'test','video.from_image','succeeded',repeat('a',64)
       FROM studio_shots WHERE project_id=$1 AND ordinal=16`, [p.id, take],
    )
    const persisted = async () => (await query<{ nodes: number; edges: number; revisions: number }>(
      `SELECT (SELECT count(*)::int FROM studio_workflow_nodes WHERE project_id=$1) AS nodes,
              (SELECT count(*)::int FROM studio_workflow_edges WHERE project_id=$1) AS edges,
              (SELECT count(*)::int FROM studio_cut_revisions WHERE project_id=$1) AS revisions`, [p.id],
    )).rows[0]!
    const a = await workflow.getGraph(uid, p.id)
    const b = await workflow.getGraph(uid, p.id)
    const summary = (await store.listProjects(uid)).projects[0]!.summary!
    assert.equal(summary.shotCount, 17)
    assert.equal(summary.readyCount, 1)
    assert.deepEqual(b.nodes.map(n => n.id), a.nodes.map(n => n.id))
    assert.equal(a.nodes.filter(n => n.kind === 'gen_video').length, 17)
    assert.equal(new Set(a.nodes.filter(n => n.kind === 'gen_tts').map(n => n.config.lineId)).size, 3)
    assert.deepEqual(await persisted(), { nodes: 0, edges: 0, revisions: 0 })
    const clip = a.nodes.find(n => n.kind === 'gen_video' && n.activeTakeId === take)!
    const cut = a.nodes.find(n => n.kind === 'compose_cut')!
    assert.ok(clip && cut)
    const first = await workflow.patchGraph(uid, p.id, {
      expectedRevisionId: null,
      timeline: {
        composeNodeId: cut.id, exportMode: 'timeline', resolution: 'vertical', subtitles: 'none',
        clips: [{ id: 'last', label: 'Shot 17', nodeId: clip.id, takeId: take, inSec: 0, outSec: 5, durationSec: 5 }],
        audioMode: 'manual', audioTracks: [], clipMode: 'manual',
      },
    })
    const original = first.timeline.revisionId
    assert.ok(original)
    assert.deepEqual(await persisted(), { nodes: a.nodes.length, edges: a.edges.length, revisions: 1 })
    const competing = await Promise.allSettled([2, 3].map(outSec => workflow.patchGraph(uid, p.id, {
      expectedRevisionId: original,
      timeline: { ...first.timeline, clips: [{ ...first.timeline.clips[0]!, outSec }] },
    })))
    assert.equal(competing.filter(r => r.status === 'fulfilled').length, 1)
    const rejected = competing.find(r => r.status === 'rejected')
    assert.ok(rejected && rejected.status === 'rejected')
    assert.equal(rejected.reason.code, 'STUDIO_REVISION_CHANGED')
    assert.equal(rejected.reason.status, 409)
    const updated = (await workflow.getGraph(uid, p.id)).timeline
    assert.ok(updated.revisionId && updated.revisionId !== original)
    assert.ok([2, 3].includes(updated.clips[0]!.outSec))
    const restore = { restoreRevisionId: original, expectedRevisionId: updated.revisionId }
    const restored = await workflow.patchGraph(uid, p.id, restore)
    assert.notEqual(restored.timeline.revisionId, updated.revisionId)
    assert.notEqual(restored.timeline.revisionId, original)
    assert.deepEqual(restored.timeline.clips, first.timeline.clips)
    assert.equal(restored.timeline.audioMode, 'manual')
    assert.deepEqual(restored.timeline.audioTracks, [])
    assert.equal(restored.timeline.resolution, 'vertical')
    await assert.rejects(workflow.patchGraph(uid, p.id, restore), { code: 'STUDIO_REVISION_CHANGED', status: 409 })
    assert.deepEqual(await persisted(), { nodes: a.nodes.length, edges: a.edges.length, revisions: 3 })
    const head = await workflow.getGraph(uid, p.id)
    assert.equal(head.timeline.revisionId, restored.timeline.revisionId)
    assert.equal(head.cutHistory?.length, 3)
    const record = await query(
      'SELECT parent_id,restored_from,take_ids FROM studio_cut_revisions WHERE id=$1 AND project_id=$2',
      [head.timeline.revisionId, p.id],
    )
    assert.deepEqual(record.rows[0], { parent_id: updated.revisionId, restored_from: original, take_ids: [take] })
    const unrelated = await store.createProject(uid, {})
    await assert.rejects(workflow.patchGraph(uid, unrelated.id, {
      expectedRevisionId: null, restoreRevisionId: original,
    }), { status: 404 })
  })

  test('workflow receipts: racing submits share one result and lookup cannot submit or cross projects', async (t) => {
    if (skip(t)) return
    const pool = getPool()
    const store = new StudioWorkflowStore(pool)
    const projects = new StudioStore(pool)
    const uid = await user()
    const other = await user()
    const p = await projects.createProject(uid, {})
    const foreign = await projects.createProject(other, {})
    const nodeId = randomUUID()
    await store.patchGraph(uid, p.id, {
      upsertNodes: [{ id: nodeId, kind: 'source_prompt', config: { text: 'first' } }],
    })
    await assert.rejects(store.patchGraph(other, foreign.id, {
      upsertNodes: [{ id: nodeId, kind: 'source_prompt', config: { text: 'other' } }],
    }), { status: 400 })
    assert.equal((await store.getGraph(uid, p.id)).nodes[0]?.config.text, 'first')
    const request = {
      pool, store, userId: uid, projectId: p.id, mode: 'single' as const, nodeId,
      operationId: randomUUID(),
    }
    const lookup = { ...request, receiptOnly: true }
    await assert.rejects(enqueueWorkflowRun(lookup), { code: 'STUDIO_RECEIPT_MISSING' })
    const [first, second] = await Promise.all([enqueueWorkflowRun(request), enqueueWorkflowRun(request)])
    assert.deepEqual(second, first)
    assert.deepEqual(await enqueueWorkflowRun(lookup), first)
    await assert.rejects(enqueueWorkflowRun({ ...lookup, userId: other }), { status: 404 })
    await assert.rejects(enqueueWorkflowRun({ ...lookup, userId: other, projectId: foreign.id }),
      { code: 'STUDIO_RECEIPT_MISSING' })
    await assert.rejects(enqueueWorkflowRun({ ...request, mode: 'downstream' }),
      { code: 'STUDIO_OPERATION_CHANGED' })
    const receipts = await query('SELECT operation_id FROM studio_run_receipts WHERE project_id=$1', [p.id])
    assert.deepEqual(receipts.rows, [{ operation_id: request.operationId }])
  })

  test('T25 rollback: leased work keeps its receipt and historical media survives GC with all new entrypoints off', async (t) => {
    if (skip(t)) return
    const pool = getPool()
    const uid = await user()
    const p = await new StudioStore(pool).createProject(uid, {})
    const store = new StudioWorkflowStore(pool)
    const root = await mkdtemp(path.join(tmpdir(), 'oc-studio-rollback-'))
    const blobs = blobStore(root)
    const [input, cut, review, take, orphan] = Array.from({ length: 5 }, () => randomUUID())
    let epoch = configRegistry.resolve('studio_film_review').epoch
    const setEnabled = (value: boolean) => {
      const entries = new Map(['revisions', 'review', 'candidates', 'preview', 'works'].map(name => [
        'studio_film_' + name, { value, updatedAt: new Date().toISOString(), updatedBy: uid },
      ] as const))
      configRegistry.applyDbSnapshot(entries, ++epoch)
    }
    try {
      setEnabled(true)
      await store.patchGraph(uid, p.id, {
        upsertNodes: [{ id: input, kind: 'gen_video' }, { id: cut, kind: 'compose_cut' }, { id: review, kind: 'qa_inspect' }],
        upsertEdges: [{ sourceNodeId: input, sourcePort: 'video', targetNodeId: review, targetPort: 'video' }],
      })
      for (const [version, id] of [take, orphan].entries()) {
        const stored = await blobs.put({
          userId: BigInt(uid), mime: 'video/mp4', source: Buffer.from('clip-' + version),
          maxBytes: 64, ref: { kind: 'take', id },
        })
        await query(`INSERT INTO studio_takes(id,project_id,owner_kind,owner_id,version,provider,op,status,blob_sha,finished_at)
          VALUES ($1,$2,'bible',$3,$4,'test','video.from_image','succeeded',$5,NOW()-INTERVAL '40 days')`,
          [id, p.id, input, version + 1, stored.sha])
      }
      const first = await store.patchGraph(uid, p.id, { expectedRevisionId: null, timeline: {
        composeNodeId: cut, resolution: '1080p', subtitles: 'none',
        clips: [{ id: 'one', nodeId: input, takeId: take, label: 'one', durationSec: 5, inSec: 0, outSec: 5 }],
        audioTracks: [], audioMode: 'manual', clipMode: 'manual',
      } })
      const old = first.timeline.revisionId
      assert.ok(old)
      const next = await store.patchGraph(uid, p.id, {
        expectedRevisionId: old, timeline: { ...first.timeline, clips: [] },
      })
      const request = { pool, store, userId: uid, projectId: p.id,
        mode: 'single' as const, nodeId: review, operationId: randomUUID() }
      const receipt = await enqueueWorkflowRun(request)
      const [leased] = await claimStudioTasks(pool, { owner: 'before-rollback', museOnline: false })
      assert.ok(leased)
      assert.deepEqual(receipt.taskIds, [leased.id])
      setEnabled(false)
      const restore = { expectedRevisionId: next.timeline.revisionId, restoreRevisionId: old }
      await assert.rejects(store.patchGraph(uid, p.id, restore), { code: 'STUDIO_FEATURE_PAUSED' })
      await assert.rejects(enqueueWorkflowRun({ ...request, operationId: randomUUID() }), { code: 'STUDIO_FEATURE_PAUSED' })
      assert.deepEqual(await enqueueWorkflowRun({ ...request, receiptOnly: true }), receipt)
      assert.deepEqual(await enqueueWorkflowRun(request), receipt)
      assert.equal((await store.getGraph(uid, p.id)).timeline.revisionId, next.timeline.revisionId)
      const gc = await runStudioGc({ pool, blobs })
      assert.equal(gc.takes, 1, 'only the unreferenced negative control should expire')
      assert.deepEqual((await query("SELECT ref_id FROM studio_blob_refs WHERE user_id=$1 AND ref_kind='take'", [uid])).rows,
        [{ ref_id: take }])
      assert.ok(await finishStudioTask(pool, leased, { status: 'done' }))
      setEnabled(true)
      const restored = await store.patchGraph(uid, p.id, restore)
      assert.equal(restored.timeline.clips[0]?.takeId, take)
      assert.notEqual(restored.timeline.revisionId, old)
      assert.deepEqual(await enqueueWorkflowRun(request), receipt)
      assert.deepEqual((await query('SELECT id, status FROM studio_tasks WHERE project_id=$1', [p.id])).rows,
        [{ id: leased.id, status: 'done' }])
      assert.equal((await query('SELECT * FROM studio_charges WHERE project_id=$1', [p.id])).rowCount, 0)
    } finally {
      configRegistry.applyDbSnapshot(new Map(), ++epoch)
      await rm(root, { recursive: true, force: true })
    }
  })

  test('project pages never skip rows that share a millisecond or a timestamp', async (t) => {
    if (skip(t)) return
    const store = new StudioStore(getPool())
    const a = await user()
    const ids: string[] = []
    for (const title of ['one', 'two', 'three'])
      ids.push((await store.createProject(a, { title })).id)
    // Codex Sol r1 P2: .123800 and .123400 collapse to the same millisecond; two rows tie exactly.
    await query(
      `UPDATE studio_projects SET updated_at='2026-10-23 01:02:03.123800+00' WHERE id=$1`,
      [ids[0]],
    )
    await query(
      `UPDATE studio_projects SET updated_at='2026-10-23 01:02:03.123400+00' WHERE id = ANY($1::uuid[])`,
      [ids.slice(1)],
    )
    const seen: string[] = []
    let before: string | undefined
    for (let i = 0; i < 5; i++) {
      const page = await store.listProjects(a, { limit: 1, before })
      seen.push(...page.projects.map((p) => p.id))
      if (!page.next) break
      assert.equal('cursor' in page.projects[0]!, false)
      before = page.next
    }
    assert.deepEqual([...seen].sort(), [...ids].sort())
    assert.equal(seen[0], ids[0])
    await assert.rejects(store.listProjects(a, { before: '2026-10-23T01:02:03.123Z' }), {
      status: 400,
    })
  })
})

describe('media studio queue', () => {
  test('lease + epoch claims, stale owners lose, idempotent enqueue', async (t) => {
    if (skip(t)) return
    const store = new StudioStore(getPool())
    const p = await store.createProject(await user(), {})
    const first = await enqueueStudioTask(getPool(), {
      projectId: p.id,
      kind: 'shot.frame',
      idempotencyKey: 'k1',
    })
    const again = await enqueueStudioTask(getPool(), {
      projectId: p.id,
      kind: 'shot.frame',
      idempotencyKey: 'k1',
    })
    assert.equal(again.id, first.id)
    assert.equal(again.created, false)
    for (let i = 2; i <= 6; i++)
      await enqueueStudioTask(getPool(), {
        projectId: p.id,
        kind: 'shot.frame',
        idempotencyKey: `k${i}`,
      })

    const [ca, cb] = await Promise.all([
      claimStudioTasks(getPool(), { owner: 'A', limit: 4, museOnline: false }),
      claimStudioTasks(getPool(), { owner: 'B', limit: 4, museOnline: false }),
    ])
    const ids = [...ca, ...cb].map((x) => x.id)
    assert.equal(ids.length, 6)
    assert.equal(new Set(ids).size, 6)
    const one = ca[0] ?? cb[0]!
    assert.equal(one.execRequestId, `studio:${one.id}`)
    assert.equal(one.attempts, 1)

    await query("UPDATE studio_tasks SET lease_until=NOW() - INTERVAL '1 second' WHERE id=$1", [
      one.id,
    ])
    const [stolen] = await claimStudioTasks(getPool(), { owner: 'C', limit: 1, museOnline: false })
    assert.equal(stolen!.id, one.id)
    assert.equal(stolen!.epoch, one.epoch + 1)
    assert.equal(stolen!.execRequestId, one.execRequestId)
    assert.equal(await renewStudioTask(getPool(), one), false)
    assert.equal(await finishStudioTask(getPool(), one, { status: 'done' }), false)
    assert.equal(
      await retryStudioTask(getPool(), stolen!, { delaySeconds: 3600, error: 'busy' }),
      true,
    )
    assert.equal(
      (await claimStudioTasks(getPool(), { owner: 'C', limit: 4, museOnline: false })).length,
      0,
    )
  })

  test('OCV5-1590: A/B claim three images and three videos per owner, not per project or worker', async (t) => {
    if (skip(t)) return
    const pool = getPool()
    const store = new StudioStore(pool)
    const uid = await user()
    const a = await store.createProject(uid, {})
    const b = await store.createProject(uid, {})
    const other = await store.createProject(await user(), {})
    const lanes = new Map<string, string>()
    for (const kind of ['gen_image', 'gen_video']) {
      for (const [i, projectId] of [a.id, b.id, b.id, a.id, other.id].entries()) {
        const nodeId = randomUUID()
        const classic = i === 1
        if (!classic) {
          await query(
            "INSERT INTO studio_workflow_nodes(id,project_id,kind,status) VALUES ($1,$2,$3,'queued')",
            [nodeId, projectId, kind],
          )
        }
        const { id } = await enqueueStudioTask(pool, {
          projectId,
          kind: classic ? 'gen' : 'workflow_node',
          payload: classic
            ? { request: { op: kind === 'gen_image' ? 'image.edit' : 'video.from_image' } }
            : { nodeId },
          idempotencyKey: nodeId,
        })
        lanes.set(id, kind)
      }
    }
    const [one, two] = await Promise.all([
      claimStudioTasks(pool, { owner: 'A', limit: 5, museOnline: true }),
      claimStudioTasks(pool, { owner: 'B', limit: 5, museOnline: false }),
    ])
    const batch = [...one, ...two]
    assert.equal(new Set(batch.map(t => t.id)).size, 8)
    assert.equal(batch.length, 8)
    assert.equal(batch.filter(t => t.projectId === other.id).length, 2)
    for (const kind of ['gen_image', 'gen_video']) {
      const claimed = batch.filter(t => t.projectId !== other.id && lanes.get(t.id) === kind)
      assert.equal(claimed.length, 3)
      assert.ok(claimed.some(t => t.kind === 'gen'))
      assert.equal(await finishStudioTask(pool, claimed[0]!, { status: 'done' }), true)
    }
    const tail = await claimStudioTasks(pool, { owner: 'A', limit: 10, museOnline: true })
    assert.deepEqual(tail.map(t => lanes.get(t.id)).sort(), ['gen_image', 'gen_video'])
    assert.ok(tail.every(t => t.attempts === 1 && !batch.some(b => b.id === t.id)))
  })

  test('muse affinity waits for an online bridge, then fails over after its deadline', async (t) => {
    if (skip(t)) return
    const store = new StudioStore(getPool())
    const p = await store.createProject(await user(), {})
    const task = await enqueueStudioTask(getPool(), {
      projectId: p.id,
      kind: 'shot.video',
      idempotencyKey: 'v1',
      affinity: 'muse',
    })
    assert.equal((await claimStudioTasks(getPool(), { owner: 'B', museOnline: false })).length, 0)
    const [served] = await claimStudioTasks(getPool(), { owner: 'A', museOnline: true })
    assert.equal(served!.id, task.id)
    assert.equal(served!.failover, false)
    await retryStudioTask(getPool(), served!, { delaySeconds: 0, error: 'again' })
    await query(
      "UPDATE studio_tasks SET affinity_deadline=NOW() - INTERVAL '1 second' WHERE id=$1",
      [task.id],
    )
    const [failover] = await claimStudioTasks(getPool(), { owner: 'B', museOnline: false })
    assert.equal(failover!.id, task.id)
    assert.equal(failover!.failover, true)
  })
})

describe('media studio blobs', () => {
  test('content is stored once and counted per site and per referencing user', async (t) => {
    if (skip(t)) return
    const root = await mkdtemp(path.join(tmpdir(), 'oc-studio-blobs-'))
    const blobs = blobStore(root)
    const a = BigInt(await user())
    const b = BigInt(await user())
    const r1 = randomUUID()
    const put1 = await blobs.put({
      userId: a,
      mime: 'image/png',
      maxBytes: 64,
      source: Buffer.from('hello world'),
      ref: { kind: 'upload', id: r1 },
    })
    assert.equal(put1.bytes, 11)
    assert.equal(put1.newForUser, true)
    const put2 = await blobs.put({
      userId: a,
      mime: 'image/png',
      maxBytes: 64,
      source: await bytesSource('hello ', 'world'),
      ref: { kind: 'take', id: randomUUID() },
    })
    assert.equal(put2.sha, put1.sha)
    assert.equal(put2.newForUser, false)
    const put3 = await blobs.put({
      userId: b,
      mime: 'image/png',
      maxBytes: 64,
      source: Buffer.from('hello world'),
      ref: { kind: 'upload', id: randomUUID() },
    })
    assert.equal(put3.newForUser, true)
    assert.equal(await quota('site'), 11)
    assert.equal(await quota(`u:${a}`), 11)
    assert.equal(await quota(`u:${b}`), 11)
    assert.equal(await liveHolds(), 0)
    await access(blobs.blobPath(put1.sha))
    assert.deepEqual(await readdir(path.join(root, 'tmp')), [])

    assert.ok(await blobs.open(a, put1.sha))
    assert.equal(await blobs.open(BigInt(await user()), put1.sha), null)

    assert.equal(await blobs.dropRefs(a, { kind: 'upload', id: r1 }), 1)
    assert.equal(await quota(`u:${a}`), 11, 'a still references the content through the take')
    assert.equal(
      await blobs.addRef(BigInt(await user()), put1.sha, { kind: 'asset', id: randomUUID() }),
      false,
    )
  })

  test('quota and disk floor refuse without leaking holds; oversize streams abort', async (t) => {
    if (skip(t)) return
    const root = await mkdtemp(path.join(tmpdir(), 'oc-studio-quota-'))
    const a = BigInt(await user())
    const small = blobStore(root, { userLimitBytes: 20n, siteLimitBytes: 30n })
    await small.put({
      userId: a,
      mime: 'audio/mpeg',
      maxBytes: 15,
      source: Buffer.from('x'.repeat(15)),
      ref: { kind: 'take', id: randomUUID() },
    })
    await assert.rejects(
      small.put({
        userId: a,
        mime: 'audio/mpeg',
        maxBytes: 10,
        source: Buffer.from('y'.repeat(10)),
        ref: { kind: 'take', id: randomUUID() },
      }),
      (e: unknown) => e instanceof StudioQuotaError && e.scope === 'user',
    )
    const b = BigInt(await user())
    await small.put({
      userId: b,
      mime: 'audio/mpeg',
      maxBytes: 12,
      source: Buffer.from('z'.repeat(12)),
      ref: { kind: 'take', id: randomUUID() },
    })
    await assert.rejects(
      small.put({
        userId: b,
        mime: 'audio/mpeg',
        maxBytes: 5,
        source: Buffer.from('w'.repeat(5)),
        ref: { kind: 'take', id: randomUUID() },
      }),
      (e: unknown) => e instanceof StudioQuotaError && e.scope === 'site',
    )
    // Quota rows keep the limits they were created with; widen them for the remaining checks.
    await query('UPDATE studio_quota SET limit_bytes=1000000')
    const disk = blobStore(root, { freeBytes: async () => 2n * 1024n ** 3n + 3n })
    await assert.rejects(
      disk.put({
        userId: b,
        mime: 'audio/mpeg',
        maxBytes: 4,
        source: Buffer.from('dddd'),
        ref: { kind: 'take', id: randomUUID() },
      }),
      (e: unknown) => e instanceof StudioQuotaError && e.scope === 'disk',
    )
    const roomy = blobStore(root)
    await assert.rejects(
      roomy.put({
        userId: b,
        mime: 'audio/mpeg',
        maxBytes: 4,
        source: await bytesSource('abc', 'def'),
        ref: { kind: 'take', id: randomUUID() },
      }),
      StudioBlobTooLargeError,
    )
    assert.equal(await liveHolds(), 0)
    assert.deepEqual(await readdir(path.join(root, 'tmp')), [])

    // A crashed writer's hold counts until it expires, then GC removes it.
    const hold = await roomy.hold(a, 1000)
    await query('UPDATE studio_quota SET limit_bytes=1020 WHERE scope=$1', [`u:${a}`])
    await assert.rejects(
      roomy.hold(a, 10),
      (e: unknown) => e instanceof StudioQuotaError && e.scope === 'user',
    )
    await query(
      "UPDATE studio_quota_holds SET expires_at=NOW() - INTERVAL '1 second' WHERE id=$1",
      [hold],
    )
    await roomy.hold(a, 10)
    await roomy.gc()
    assert.equal(await liveHolds(), 1)
  })

  test('an expired hold is re-admitted at settle; addRef keeps usage while any ref survives', async (t) => {
    if (skip(t)) return
    const root = await mkdtemp(path.join(tmpdir(), 'oc-studio-readmit-'))
    const u = BigInt(await user())
    // holdTtlSeconds 0: the hold is already expired when the write settles (Codex code r1 P1).
    const lapsed = blobStore(root, { holdTtlSeconds: 0 })
    const takeId = randomUUID()
    const put = await lapsed.put({
      userId: u,
      mime: 'image/png',
      maxBytes: 16,
      source: Buffer.from('lapsed hold'),
      ref: { kind: 'take', id: takeId },
    })
    assert.equal(await quota(`u:${u}`), put.bytes)
    assert.equal(await liveHolds(), 0)
    const assetId = randomUUID()
    assert.equal(await lapsed.addRef(u, put.sha, { kind: 'asset', id: assetId }), true)
    await lapsed.dropRefs(u, { kind: 'take', id: takeId })
    assert.equal(await quota(`u:${u}`), put.bytes, 'the asset ref still holds the content')
    await lapsed.dropRefs(u, { kind: 'asset', id: assetId })
    assert.equal(await quota(`u:${u}`), 0)
    assert.equal(await lapsed.addRef(u, put.sha, { kind: 'asset', id: randomUUID() }), false)
  })

  test('a hold that lapses while settle waits on its locks is re-admitted', async (t) => {
    if (skip(t)) return
    const root = await mkdtemp(path.join(tmpdir(), 'oc-studio-lapse-'))
    const u = BigInt(await user())
    await query(`UPDATE studio_quota SET limit_bytes=1000000000 WHERE scope='site'`)
    const a = Buffer.from('a'.repeat(16))
    const shaA = createHash('sha256').update(a).digest('hex')
    // Codex code r2 P1: A's settle transaction begins before its hold expires, then waits on the
    // sha lock until it has; B is admitted in the meantime, so A must be re-checked and refused.
    const locker = await getPool().connect()
    try {
      await locker.query('BEGIN')
      await locker.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`studio-blob:${shaA}`])
      const short = blobStore(root, { holdTtlSeconds: 1, userLimitBytes: 16n })
      const pending = short.put({
        userId: u,
        mime: 'image/png',
        maxBytes: 16,
        source: a,
        ref: { kind: 'take', id: randomUUID() },
      })
      pending.catch(() => {})
      let blocked = false
      for (let i = 0; i < 100; i++) {
        const w = await locker.query<{ blocked: boolean }>(
          `SELECT EXISTS (
             SELECT FROM pg_locks held JOIN pg_locks waiting
               USING (locktype, database, classid, objid, objsubid)
             WHERE held.pid = pg_backend_pid() AND held.locktype = 'advisory'
               AND held.granted AND NOT waiting.granted
           ) AS blocked`,
        )
        if (w.rows[0]!.blocked) {
          blocked = true
          break
        }
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.ok(blocked, 'settle must block on this transaction’s blob lock before its hold lapses')
      await new Promise((r) => setTimeout(r, 1300))
      const b = await blobStore(root, { userLimitBytes: 16n }).put({
        userId: u,
        mime: 'image/png',
        maxBytes: 16,
        source: Buffer.from('b'.repeat(16)),
        ref: { kind: 'take', id: randomUUID() },
      })
      assert.equal(await quota(`u:${u}`), b.bytes)
      await locker.query('COMMIT')
      await assert.rejects(
        pending,
        (e: unknown) => e instanceof StudioQuotaError && e.scope === 'user',
      )
    } finally {
      await locker.query('ROLLBACK').catch(() => {})
      locker.release()
    }
    assert.equal(await quota(`u:${u}`), 16)
    assert.equal(await liveHolds(), 0)
  })

  test('gc deletes unreferenced content and the GC tick purges old deleted projects', async (t) => {
    if (skip(t)) return
    const root = await mkdtemp(path.join(tmpdir(), 'oc-studio-gc-'))
    const blobs = blobStore(root)
    const store = new StudioStore(getPool())
    const uid = await user()
    const p = await store.createProject(uid, {})
    const assetId = randomUUID()
    const stored = await blobs.put({
      userId: BigInt(uid),
      mime: 'image/png',
      maxBytes: 32,
      source: Buffer.from('reference image'),
      ref: { kind: 'upload', id: assetId },
    })
    await store.addUploadAsset(uid, p.id, {
      assetId,
      name: 'ref.png',
      blobSha: stored.sha,
      mime: 'image/png',
      bytes: stored.bytes,
    })
    await store.deleteProject(uid, p.id)
    let out = await runStudioGc({ pool: getPool(), blobs })
    assert.equal(out.projects, 0, 'kept for 7 days after soft delete')
    await query("UPDATE studio_projects SET deleted_at=NOW() - INTERVAL '8 days' WHERE id=$1", [
      p.id,
    ])
    out = await runStudioGc({ pool: getPool(), blobs })
    assert.equal(out.projects, 1)
    assert.equal(await quota(`u:${uid}`), 0)
    assert.equal(out.blobs, 0, 'unreferenced content waits out its grace period')
    await query("UPDATE studio_blobs SET created_at=NOW() - INTERVAL '2 hours'")
    out = await runStudioGc({ pool: getPool(), blobs })
    assert.equal(out.blobs, 1)
    assert.equal(await quota('site'), 0)
    await assert.rejects(access(blobs.blobPath(stored.sha)))
  })
})

describe('media studio music catalog (0329, OCV5-591 M1)', () => {
  async function catalogRow(over: Record<string, unknown> = {}) {
    const root = await mkdtemp(path.join(tmpdir(), 'oc-studio-cat-'))
    const blobs = blobStore(root)
    const audio = await blobs.putSite(Buffer.from(`ID3 audio ${randomUUID()}`), 'audio/mpeg')
    const evidence = await blobs.putSite(Buffer.from(`PNG snapshot ${randomUUID()}`), 'image/png')
    const row = {
      license: 'CC-BY-4.0',
      attribution_required: true,
      attribution_text: '"Snowfield" by Example, CC BY 4.0',
      active: true,
      retired_reason: null,
      ...over,
    }
    const id = randomUUID()
    await query(
      `INSERT INTO studio_music_catalog(id, title, artist, source, source_track_id, landing_url, license,
         license_url, attribution_required, attribution_text, duration_ms, bpm, moods, genres, blob_sha,
         mime, evidence_sha, evidence, verified_at, verified_by, active, retired_reason)
       VALUES ($1, 'Snowfield', 'Example', 'openverse', $2, 'https://example.org/t/1', $3,
         'https://creativecommons.org/licenses/by/4.0/', $4, $5, 52000, 72, '{calm,warm}', '{piano}', $6,
         'audio/mpeg', $7, '{"licenseTextSeen":"CC BY 4.0"}'::jsonb, NOW(), 'claude', $8, $9)`,
      [
        id,
        id,
        row.license,
        row.attribution_required,
        row.attribution_text,
        audio,
        evidence,
        row.active,
        row.retired_reason,
      ],
    )
    return { id, blobs, audio, evidence }
  }

  test('catalog audio and evidence are site-owned: counted once, never collected while listed', async (t) => {
    if (skip(t)) return
    const { id, blobs, audio, evidence } = await catalogRow()
    const site = await quota('site')
    assert.ok(site > 0)
    // The same content again is stored and counted once.
    const content = await readFile(blobs.blobPath(audio))
    assert.equal(await blobs.putSite(content, 'audio/mpeg'), audio)
    assert.equal(await quota('site'), site)
    await query("UPDATE studio_blobs SET created_at = NOW() - INTERVAL '2 hours'")
    assert.equal(await blobs.gc(), 0, 'no user ref, but the catalog holds both blobs')
    await query(
      `UPDATE studio_music_catalog SET active = FALSE, retired_reason = 'source changed' WHERE id = $1`,
      [id],
    )
    assert.equal(await blobs.gc(), 0, 'a retired row is still licence evidence')
    await query('DELETE FROM studio_music_catalog WHERE id = $1', [id])
    assert.equal(await blobs.gc(), 2)
    await assert.rejects(access(blobs.blobPath(audio)))
    await assert.rejects(access(blobs.blobPath(evidence)))
    assert.equal(await quota('site'), 0)
  })

  test('licence rules are enforced by the schema', async (t) => {
    if (skip(t)) return
    await assert.rejects(
      catalogRow({ attribution_text: '' }),
      /check/i,
      'CC BY needs its attribution text',
    )
    await assert.rejects(
      catalogRow({ attribution_required: false }),
      /check/i,
      'CC BY always requires attribution',
    )
    await assert.rejects(
      catalogRow({ license: 'CC0-1.0', attribution_required: true }),
      /check/i,
      'CC0 never requires attribution',
    )
    await assert.rejects(
      catalogRow({ license: 'CC-BY-NC-4.0' }),
      /check/i,
      'non-commercial licences are refused',
    )
    await assert.rejects(catalogRow({ active: false }), /check/i, 'retiring needs a reason')
    const ok = await catalogRow({
      license: 'CC0-1.0',
      attribution_required: false,
      attribution_text: '',
    })
    assert.ok(ok.id)
  })

  test('re-importing an orphaned site blob restarts its grace period (code r1 P1)', async (t) => {
    if (skip(t)) return
    const blobs = blobStore(await mkdtemp(path.join(tmpdir(), 'oc-studio-orphan-')))
    const content = Buffer.from('ID3 orphan from an earlier import')
    const sha = await blobs.putSite(content, 'audio/mpeg')
    await query(
      "UPDATE studio_blobs SET created_at = NOW() - INTERVAL '2 hours' WHERE sha256 = $1",
      [sha],
    )
    assert.equal(await blobs.putSite(content, 'audio/mpeg'), sha)
    assert.equal(await blobs.gc(), 0, 'fresh again: the import has its full hour to list it')
    await access(blobs.blobPath(sha))
  })

  test('importing verified tracks: once per track, refused when a file changed after verification', async (t) => {
    if (skip(t)) return
    const dir = await mkdtemp(path.join(tmpdir(), 'oc-studio-import-'))
    const blobs = blobStore(await mkdtemp(path.join(tmpdir(), 'oc-studio-import-blobs-')))
    const put = async (name: string, body: string) => {
      await mkdir(path.join(dir, path.dirname(name)), { recursive: true })
      await writeFile(path.join(dir, name), body)
      return createHash('sha256').update(body).digest('hex')
    }
    const entry = async (id: string) => ({
      source: 'incompetech',
      sourceTrackId: id,
      title: `Track ${id}`,
      artist: 'Kevin MacLeod',
      landingUrl: `https://incompetech.com/music/royalty-free/index.html?isrc=${id}`,
      license: 'CC-BY-4.0',
      licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
      attributionText: `"Track ${id}" Kevin MacLeod (incompetech.com)`,
      durationMs: 90000,
      bpm: 82,
      moods: ['宁静'],
      mime: 'audio/mpeg',
      audioPath: `tracks/${id}.mp3`,
      audioSha: await put(`tracks/${id}.mp3`, `ID3 audio ${id}`),
      evidencePath: `evidence/${id}.png`,
      evidenceSha: await put(`evidence/${id}.png`, `PNG page ${id}`),
      verifiedAt: '2026-10-23T06:56:16.472Z',
      verifiedBy: 'claude',
    })
    const entries = parseCatalogManifest([await entry('A1'), await entry('B2')])
    const first = await importCatalogEntries({ pool: getPool(), blobs, dir, entries })
    assert.deepEqual(first, {
      inserted: ['incompetech:A1', 'incompetech:B2'],
      skipped: [],
      failed: [],
    })
    const again = await importCatalogEntries({ pool: getPool(), blobs, dir, entries })
    assert.deepEqual(again.skipped, ['incompetech:A1', 'incompetech:B2'])
    const row = await query<{ required: boolean; text: string }>(
      "SELECT attribution_required AS required, attribution_text AS text FROM studio_music_catalog WHERE source_track_id = 'A1'",
    )
    assert.deepEqual(row.rows[0], {
      required: true,
      text: '"Track A1" Kevin MacLeod (incompetech.com)',
    })

    const c3 = await entry('C3')
    await writeFile(path.join(dir, c3.audioPath), 'swapped after verification')
    const bad = await importCatalogEntries({
      pool: getPool(),
      blobs,
      dir,
      entries: parseCatalogManifest([c3]),
    })
    assert.equal(bad.failed[0]?.reason, 'audio file changed since it was verified')
    // A symlink pointing outside the manifest dir is refused even when its hash matches (code r3 P1).
    const outside = await mkdtemp(path.join(tmpdir(), 'oc-studio-outside-'))
    await writeFile(path.join(outside, 'private.mp3'), 'ID3 audio D4')
    const d4 = await entry('D4')
    await rm(path.join(dir, d4.audioPath))
    await symlink(path.join(outside, 'private.mp3'), path.join(dir, d4.audioPath))
    const linked = await importCatalogEntries({
      pool: getPool(),
      blobs,
      dir,
      entries: parseCatalogManifest([d4]),
    })
    assert.equal(linked.failed[0]?.reason, 'file is outside the manifest dir')
    const n = await query<{ n: string }>('SELECT COUNT(*)::text AS n FROM studio_music_catalog')
    assert.equal(n.rows[0]!.n, '2')
  })

  test('a user track needs the rights statement', async (t) => {
    if (skip(t)) return
    const uid = await user()
    const insert = (statement: unknown) =>
      query(
        `INSERT INTO studio_user_tracks(id, user_id, title, blob_sha, mime, rights_statement)
         VALUES ($1, $2, 'demo', $3, 'audio/mpeg', $4::jsonb)`,
        [randomUUID(), uid, 'a'.repeat(64), JSON.stringify(statement)],
      )
    await assert.rejects(insert({}), /check/i)
    await assert.rejects(insert({ statement: 'yes' }), /check/i)
    await insert({ statement: 'own_or_licensed', acceptedAt: '2026-10-23T00:00:00Z' })
  })
})
