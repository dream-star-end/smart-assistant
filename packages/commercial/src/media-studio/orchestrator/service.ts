import { placeCreative, queueCreative } from './creativeStudio.js'
// OCV5-591 A2-1a — user actions on the orchestrator: start a draft, approve a waiting plan, adopt a
// take. Each is one transaction scoped to the caller's project; the project is advanced afterwards.

import type { Pool, PoolClient } from 'pg'

import { randomUUID } from 'node:crypto'

import { HttpError } from '../../http/util.js'
import { ComposeSpecError, type MusicEdit, validateMusicEdit } from '../compose/spec.js'
import { getOwnedTrack } from '../music/ownerTracks.js'
import { voiceCustomOn } from '../providers/adapters/minimaxSpeech.js'
import { studioFlowChannel } from '../providers/flowCapabilities.js'
import type { MediaRequest } from '../providers/types.js'
import { cutIdentity, resolveExportNode } from '../workflow/cutIdentity.js'
import { forCut } from '../workflow/cutRevisions.js'
import { StudioWorkflowStore } from '../workflow/store.js'
import { enqueueStudioTask } from '../queue.js'
import { STUDIO_MAX_TARGET_SEC, appendStudioEvent } from '../store.js'
import { type AdvanceDeps, dispatchRequest, loadState } from './advance.js'
import { missingPlanMedia } from './decide.js'
import { selectProjectMedia } from './mediaSelection.js'
import {
  type AnnotationApi,
  MAX_ANNOTATIONS_PER_PROJECT,
  MAX_INTERPRET_INFLIGHT,
  makeAnnotationApi,
} from './annotations.js'
import { loadComposeInputs } from './compose.js'
import { parseVariant, variantKey } from './composeJob.js'
import { reserveDirectorStep } from './directorBudget.js'
import { applyStudioFlow, queueStudioFlow } from './flowStudio.js'
import { PAUSE_PROVIDER_CODES } from './providerFailure.js'

export interface OrchestratorApi {
  creative?(
    uid: string,
    projectId: string,
    body: Record<string, unknown>,
    place: boolean,
  ): Promise<{ assetId: string }>
  start(userId: string, projectId: string): Promise<void>
  approve(userId: string, projectId: string): Promise<void>
  selectTake(userId: string, takeId: string): Promise<{ projectId: string }>
  generateFlow(
    userId: string,
    projectId: string,
    body: Record<string, unknown>,
  ): Promise<{ assetId: string }>
  applyFlow(
    userId: string,
    projectId: string,
    body: Record<string, unknown>,
  ): Promise<{ takeId: string }>
  /** Design or clone a voice with MiniMax (user decision 2026-10-23 13:03); runs as a studio task. */
  createVoice(
    userId: string,
    projectId: string,
    body: Record<string, unknown>,
  ): Promise<{ assetId: string }>
  /** Use a ready designed / cloned voice for the narration lines not voiced yet. */
  useVoiceForNarration(userId: string, assetId: string): Promise<{ projectId: string }>
  /** OCV5-591 M1: use a catalog / library track as the project's music (a free music take). */
  selectMusic(
    userId: string,
    projectId: string,
    body: Record<string, unknown>,
  ): Promise<{ queued: true }>
  /** OCV5-591 M1: trim / place / loop / fades / ducking for the project's music. */
  setMusicEdit(userId: string, projectId: string, body: Record<string, unknown>): Promise<MusicEdit>
  /**
   * OCV5-591 A2-1c: the film in another export format. Free (user decision 2026-10-23 22:13);
   * a film already composed for the same format and inputs is returned instead of re-composing.
   */
  requestExport(
    userId: string,
    projectId: string,
    body: Record<string, unknown>,
  ): Promise<{ queued: true; nodeId?: string; runId?: string; exportId?: string } | { reused: true; takeId: string }>
  /** Send a project- or shot-level director instruction directly into the interpret pipeline. */
  sendDirectorMessage(
    userId: string,
    projectId: string,
    body: Record<string, unknown>,
  ): Promise<{ eventId: string; annotationId: string; taskId: string }>
  /** Advance soon, off the request path. */
  kick(projectId: string): void
  /** OCV5-591 A2-1b-2: drafts, send → interpret, apply / reject. */
  annotations: AnnotationApi
}

const notFound = () => new HttpError(404, 'NOT_FOUND', 'not found')
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function inTx<T>(pool: Pool, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect()
  try {
    await c.query('BEGIN')
    const out = await fn(c)
    await c.query('COMMIT')
    return out
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    c.release()
  }
}

const str = (v: unknown, max: number): string | null =>
  typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : null

export function makeOrchestratorApi(
  pool: Pool,
  kick: (projectId: string) => void,
  deps?: AdvanceDeps,
): OrchestratorApi {
  return {
    kick,
    annotations: makeAnnotationApi(pool, deps, kick),
    async start(userId, projectId) {
      await inTx(pool, async (c) => {
        // One running project per user (backend plan §3): serialize the decision per user.
        await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`studio-user:${userId}`])
        const r = await c.query<{ status: string; brief: string; target_sec: number }>(
          `SELECT status, brief, target_sec FROM studio_projects
            WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL FOR UPDATE`,
          [projectId, userId],
        )
        const p = r.rows[0]
        if (!p) throw notFound()
        if (p.status !== 'draft')
          throw new HttpError(409, 'STUDIO_BAD_TRANSITION', `cannot start a ${p.status} project`)
        if (!p.brief.trim())
          throw new HttpError(400, 'STUDIO_BRIEF_REQUIRED', 'write the brief first')
        if (p.target_sec > STUDIO_MAX_TARGET_SEC) {
          throw new HttpError(
            409,
            'STUDIO_TARGET_TOO_LONG',
            `target length must be at most ${STUDIO_MAX_TARGET_SEC} s`,
          )
        }
        const busy = await c.query(
          `SELECT 1 FROM studio_projects WHERE user_id = $1 AND id <> $2 AND deleted_at IS NULL
              AND status IN ('planning', 'running', 'composing') LIMIT 1`,
          [userId, projectId],
        )
        if (busy.rowCount)
          throw new HttpError(409, 'STUDIO_PROJECT_BUSY', 'another project is still running')
        await c.query(
          `UPDATE studio_projects SET status = 'planning', settings = settings - 'planFailed',
                  rev = rev + 1, updated_at = NOW() WHERE id = $1`,
          [projectId],
        )
        await appendStudioEvent(c, projectId, 'project.started', {
          message: '开拍了，导演 agent 正在写分镜。',
        })
      })
      kick(projectId)
    },
    async approve(userId, projectId) {
      await inTx(pool, async (c) => {
        const r = await c.query<{
          status: string
          reason: string | null
        }>(
          `SELECT status, settings->>'awaitingReason' AS reason
             FROM studio_projects WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL FOR UPDATE`,
          [projectId, userId],
        )
        const p = r.rows[0]
        if (!p) throw notFound()
        // compose_failed: the user asks the director to compose the film again (free). Nothing
        // retried it and no page offered it, so a failed compose left the project stuck unless a
        // note was written (INC-20261027-STUDIO-COMPOSE-FAILED-NO-RETRY).
        if (
          p.status !== 'awaiting_user' ||
          (p.reason !== 'approve_plan' &&
            p.reason !== 'budget' &&
            p.reason !== 'compose_failed' &&
            p.reason !== 'provider_failure')
        ) {
          throw new HttpError(409, 'STUDIO_BAD_TRANSITION', 'nothing to approve')
        }
        if (p.reason === 'approve_plan') {
          if (!deps) throw new HttpError(503, 'STUDIO_ORCHESTRATOR_OFF', 'the director agent is not running')
          // The owned project is still locked. Read all takes, not the capped UI snapshot.
          const ctx = await loadState(c, deps, projectId)
          if (!ctx) throw notFound()
          const { settings } = ctx.project
          const missing = missingPlanMedia(ctx.state, (op, exclude, shotId) => {
            const redo = shotId && ctx.specs.get(shotId)?.redo
            const actualOp = op === 'image.generate' && redo && typeof redo === 'object' && 'edit' in redo && redo.edit
              ? 'image.edit' : op
            return !!selectProjectMedia(deps.providers, { id: userId }, actualOp, settings, { exclude })
          })
          if (missing === 'image')
            throw new HttpError(409, 'STUDIO_PLAN_IMAGE_UNAVAILABLE', '缺少可用的设定图或首帧模型，方案尚未启动。')
          if (missing === 'video')
            throw new HttpError(409, 'STUDIO_PLAN_VIDEO_UNAVAILABLE', '缺少可用的图生视频模型，方案尚未启动。')
          if (missing === 'voice')
            throw new HttpError(409, 'STUDIO_PLAN_VOICE_UNAVAILABLE', '缺少可用的配音服务或音色，方案尚未启动。')
        }
        if (p.reason === 'provider_failure') {
          // A stale tab cannot resume a pooled step into an offline provider or
          // silently move a subscription request to another paid channel.
          if (deps) {
            const pending = await c.query<{ provider: string }>(
              `SELECT DISTINCT t.provider FROM studio_takes t JOIN studio_projects p ON p.id=t.project_id
                WHERE t.project_id=$1 AND t.status='failed' AND t.provider IN ('flow-image','flow-video')
                  AND COALESCE(p.settings->>(CASE WHEN t.provider='flow-image' THEN 'imageProvider'
                    ELSE 'videoProvider' END),t.provider)=t.provider
                  AND error_code = ANY($2::text[])
                  AND (meta->>'providerFailureAcknowledged') IS DISTINCT FROM 'true'`,
              [projectId, PAUSE_PROVIDER_CODES],
            )
            for (const row of pending.rows) {
              const channel = studioFlowChannel(row.provider)
              const ready = channel && deps.providers.candidates(channel.kind, channel.resumeOp, { id: userId })
              if (!ready?.some((p) => p.id === row.provider))
                throw new HttpError(409, 'STUDIO_FLOW_UNAVAILABLE', 'Flow still offline')
            }
          }
          await c.query(
            `UPDATE studio_takes SET meta = meta || '{"providerFailureAcknowledged":true}'::jsonb
              WHERE project_id = $1 AND status = 'failed' AND error_code = ANY($2::text[])`,
            [projectId, PAUSE_PROVIDER_CODES],
          )
        }
        await c.query(
          `UPDATE studio_projects SET status = 'running', settings = settings - 'awaitingReason',
                  rev = rev + 1, updated_at = NOW() WHERE id = $1`,
          [projectId],
        )
        await appendStudioEvent(c, projectId, 'project.approved', {
          message:
            p.reason === 'provider_failure'
              ? '继续制作，已保留的结果会复用。'
              : p.reason === 'compose_failed'
                ? '重新合成成片（不收费）。'
                : '方案已确认，开始生成。',
        })
      })
      kick(projectId)
    },
    async createVoice(userId, projectId, body) {
      if (!deps)
        throw new HttpError(503, 'STUDIO_ORCHESTRATOR_OFF', 'the director agent is not running')
      const mode = body.mode
      if (mode !== 'design' && mode !== 'clone')
        throw new HttpError(400, 'BAD_REQUEST', 'mode must be design or clone')
      // Reserved, not open (user 2026-10-24 05:02): nothing is created or charged.
      if (!voiceCustomOn())
        throw new HttpError(
          409,
          'STUDIO_VOICE_CUSTOM_OFF',
          'voice design and clone are not open yet',
        )
      const name = str(body.name, 40)
      if (!name) throw new HttpError(400, 'BAD_REQUEST', 'name must be 1..40 chars')
      const preview = body.previewText === undefined ? null : str(body.previewText, 200)
      if (body.previewText !== undefined && !preview)
        throw new HttpError(400, 'BAD_REQUEST', 'previewText must be 1..200 chars')
      const assetId = await inTx(pool, async (c) => {
        const r = await c.query<{ status: string }>(
          'SELECT status FROM studio_projects WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL FOR UPDATE',
          [projectId, userId],
        )
        const p = r.rows[0]
        if (!p) throw notFound()
        if (['done', 'canceled', 'failed'].includes(p.status)) {
          throw new HttpError(
            409,
            'STUDIO_BAD_TRANSITION',
            `cannot add a voice to a ${p.status} project`,
          )
        }
        let req: MediaRequest
        let descriptor: string
        if (mode === 'design') {
          const prompt = str(body.prompt, 600)
          if (!prompt) throw new HttpError(400, 'BAD_REQUEST', 'describe the voice in 1..600 chars')
          if (!preview) throw new HttpError(400, 'BAD_REQUEST', 'a preview line is required')
          req = { op: 'voice.design', prompt, text: preview, label: name }
          descriptor = prompt
        } else {
          // Cloning needs the uploader's own statement (OCV5-589 / D7) and their own uploaded sample.
          if (body.consent !== true) {
            throw new HttpError(
              400,
              'CLONE_CONSENT_REQUIRED',
              'confirm the sample is your own voice or you are authorized to use it',
            )
          }
          const sampleId = typeof body.sampleAssetId === 'string' ? body.sampleAssetId : ''
          const s = await c.query<{ blob_sha: string | null; mime: string | null; name: string }>(
            `SELECT blob_sha, meta->>'mime' AS mime, name FROM studio_assets
              WHERE id::text = $1 AND project_id = $2 AND user_id = $3 AND kind = 'upload'`,
            [sampleId, projectId, userId],
          )
          const sample = s.rows[0]
          if (!sample?.blob_sha || !sample.mime?.startsWith('audio/')) {
            throw new HttpError(
              400,
              'BAD_REQUEST',
              'choose an uploaded audio sample of this project',
            )
          }
          req = {
            op: 'voice.clone',
            label: name,
            inputs: [{ role: 'source', blobSha: sample.blob_sha }],
            consent: { statement: 'self_or_authorized', acceptedAt: new Date().toISOString() },
            ...(preview ? { text: preview } : {}),
          }
          descriptor = `快速复刻：${sample.name}`.slice(0, 200)
        }
        const id = randomUUID()
        await c.query(
          `INSERT INTO studio_assets(id, project_id, user_id, kind, name, descriptor, meta)
           VALUES ($1, $2, $3, 'voice', $4, $5, $6::jsonb)`,
          [id, projectId, userId, name, descriptor, JSON.stringify({ mode })],
        )
        const outcome = await dispatchRequest(
          c,
          deps,
          { id: projectId, userId },
          { ownerKind: 'bible', ownerId: id, op: req.op, exclude: [] },
          req,
        )
        if (outcome === 'no_provider')
          throw new HttpError(409, 'STUDIO_VOICE_UNAVAILABLE', 'no voice provider is configured')
        await appendStudioEvent(c, projectId, 'voice.requested', {
          assetId: id,
          message: mode === 'design' ? `正在设计音色「${name}」` : `正在复刻音色「${name}」`,
        })
        return id
      })
      return { assetId }
    },
    async requestExport(userId, projectId, body) {
      if (!deps?.compose?.configured())
        throw new HttpError(503, 'STUDIO_COMPOSE_OFF', 'the compose sandbox is not configured')
      const variant = parseVariant(body)
      if (!variant) throw new HttpError(400, 'BAD_REQUEST', 'resolution and subtitles are required')
      return inTx(pool, async (c) => {
        const r = await c.query<{ status: string; aspect: string; settings: Record<string, unknown> }>(
          'SELECT status, aspect, settings FROM studio_projects WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL FOR UPDATE',
          [projectId, userId],
        )
        const p = r.rows[0]
        if (!p) throw notFound()
        const inputs = await loadComposeInputs(c, projectId, variant)
        if (!inputs) throw notFound()
        const vKey = variantKey(variant)
        // P0-4: support DAG compose_cut projects (0 legacy shots) as well as legacy storyboard films.
        if (inputs.shots.length === 0 || body.composeNodeId !== undefined || body.revisionId !== undefined) {
          const graph = await new StudioWorkflowStore(pool).loadTopology(c, projectId)
          const cut = resolveExportNode(graph.nodes, body.composeNodeId)
          const nodeId = cut.id
          const settings = await forCut(c, projectId, p.settings, nodeId)
          const revisionId = (settings.workflowTimeline as { revisionId?: string } | undefined)?.revisionId
          if (body.revisionId !== undefined && revisionId !== body.revisionId) {
            throw new HttpError(409, 'STUDIO_REVISION_CHANGED', '时间轴已变化，请重新确认导出。')
          }
          const inputsKey = cutIdentity(cut, graph.nodes, graph.edges, settings, p.aspect, variant)
          const exact = await c.query<{id:string}>(
            `SELECT t.id::text AS id FROM studio_takes t
             WHERE t.project_id=$1 AND t.owner_kind='final' AND t.owner_id=$2 AND t.status='succeeded'
             AND t.meta->>'inputsKey'=$3 AND t.meta->>'variantKey'=$4
             AND EXISTS (SELECT 1 FROM studio_blob_refs b WHERE b.user_id=$5 AND b.ref_kind='final'
                 AND b.ref_id=t.id AND b.sha256=t.blob_sha)
             AND (t.meta->>'srtSha' IS NULL OR EXISTS (SELECT 1 FROM studio_blob_refs s WHERE s.user_id=$5
                 AND s.ref_kind='final' AND s.ref_id=t.id AND s.sha256=t.meta->>'srtSha'))
             ORDER BY t.version DESC LIMIT 1`, [projectId,nodeId,inputsKey,vKey,userId])
          const identity = body.deliveryReceiptVersion === 1 ? {nodeId, ...(revisionId ? {revisionId} : {})} : {}
          if (exact.rows[0]) return {reused:true as const,takeId:exact.rows[0].id, ...identity}
          if (cut.status === 'queued' || cut.status === 'running') {
            const pending = await c.query<{rid:string}>(
              `SELECT payload->>'runId' AS rid FROM studio_tasks WHERE project_id=$1
                AND kind='workflow_node' AND status IN ('queued','leased') AND payload->>'nodeId'=$2
                AND payload->>'inputsKey'=$3 LIMIT 1`, [projectId,nodeId,inputsKey])
            const rid = pending.rows[0]?.rid
            if (rid) return {queued:true as const,runId:rid,...identity}
            throw new HttpError(409,'STUDIO_WORKFLOW_ACTIVE','此分支正在合成，请保留当前任务。')
          }
          if (!cut.activeTakeId && cut.status !== 'succeeded') {
            throw new HttpError(409, 'STUDIO_NOT_DONE', '请先完成这个分支的首次合成。')
          }
          const runId = randomUUID()
          await c.query(
            `UPDATE studio_workflow_nodes SET status = 'queued', progress = 0,
              progress_label = '已入队等待导出', last_error = NULL, updated_at = NOW()
              WHERE id = $1 AND project_id = $2`,
            [nodeId,projectId],
          )
          await enqueueStudioTask(c, {
            projectId, kind:'workflow_node', idempotencyKey:`wf:${runId}:${nodeId}`,
            payload:{nodeId,runId,cascadeIds:[nodeId],inputsKey,exportVariant:variant},
          })
          await appendStudioEvent(c, projectId, 'compose.export_requested', {
            variantKey: vKey,
            nodeId,
            message: '正在按新规格重新合成，免费。',
          })
          kick(projectId)
          return body.deliveryReceiptVersion === 1
            ? { queued: true as const, runId, ...identity }
            : { queued: true as const }
        }
        if (p.status !== 'done')
          throw new HttpError(409, 'STUDIO_NOT_DONE', 'the film is not composed yet')
        const same = await c.query<{ id: string }>(
          `SELECT id::text AS id FROM studio_takes
            WHERE project_id = $1 AND owner_kind = 'final' AND status = 'succeeded'
              AND meta->>'variantKey' = $2 AND meta->>'inputsKey' = $3
            ORDER BY version DESC LIMIT 1`,
          [projectId, vKey, inputs.inputsKey],
        )
        if (same.rows[0]) return { reused: true as const, takeId: same.rows[0].id }
        // A failed attempt for these inputs does not block another request for them.
        const tries = await c.query<{ n: string }>(
          `SELECT COUNT(*)::text AS n FROM studio_tasks WHERE project_id = $1 AND kind = 'compose' AND status IN ('failed','canceled')`,
          [projectId],
        )
        const task = await enqueueStudioTask(c, {
          projectId,
          kind: 'compose',
          idempotencyKey: `compose:${projectId}:${inputs.inputsKey}:export:${tries.rows[0]!.n}`,
          payload: { reason: 'export', variant },
        })
        await appendStudioEvent(c, projectId, 'compose.export_requested', {
          variantKey: vKey,
          message: '正在按新规格重新合成，免费。',
        })
        // On a duplicate submission enqueueStudioTask returns the original identity.
        return body.deliveryReceiptVersion === 1
          ? { queued: true as const, exportId: task.id }
          : { queued: true as const }
      })
    },
    async selectMusic(userId, projectId, body) {
      if (!deps)
        throw new HttpError(503, 'STUDIO_ORCHESTRATOR_OFF', 'the director agent is not running')
      const providerId = str(body.providerId, 40)
      const trackId = str(body.trackId, 36)
      if (!providerId || !trackId)
        throw new HttpError(400, 'BAD_REQUEST', 'providerId and trackId are required')
      const source = deps.providers.get(providerId)
      if (!source || source.kind !== 'music' || !source.search)
        throw new HttpError(400, 'BAD_REQUEST', 'providerId is not a music source')
      await inTx(pool, async (c) => {
        const r = await c.query<{ status: string }>(
          'SELECT status FROM studio_projects WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL FOR UPDATE',
          [projectId, userId],
        )
        const p = r.rows[0]
        if (!p) throw notFound()
        // A finished film may change its music: it then goes back to the director (A2-1c).
        if (['canceled', 'failed'].includes(p.status))
          throw new HttpError(409, 'STUDIO_BAD_TRANSITION', `cannot change a ${p.status} project`)
        // P0-4: synchronously validate trackId existence for catalog / user-library music sources.
        if (source.adapter === 'curated-catalog') {
          if (!UUID_RE.test(trackId)) throw notFound()
          const found = await c.query(
            'SELECT 1 FROM studio_music_catalog WHERE id = $1 AND active',
            [trackId],
          )
          if (!found.rowCount) throw notFound()
        } else if (source.adapter === 'user-library') {
          if (!UUID_RE.test(trackId) || !(await getOwnedTrack(c, userId, trackId))) throw notFound()
        }
        const outcome = await dispatchRequest(
          c,
          deps,
          { id: projectId, userId },
          {
            ownerKind: 'music',
            ownerId: projectId,
            op: 'music.fetch',
            exclude: [],
            only: providerId,
          },
          { op: 'music.fetch', trackId },
        )
        if (outcome === 'no_provider')
          throw new HttpError(409, 'STUDIO_MUSIC_UNAVAILABLE', 'this music source is not available')
        // A finished film goes back to the director, who re-composes it with the new music (free).
        await c.query(
          `UPDATE studio_projects SET status = 'running', settings = settings - 'awaitingReason', rev = rev + 1, updated_at = NOW()
            WHERE id = $1 AND status = 'done'`,
          [projectId],
        )
        // Paused after a compose finished (resume would land on done): resume to the director
        // instead (code r2 P1), so the new music is composed.
        await c.query(
          `UPDATE studio_projects SET settings = settings || '{"resumeTo":"running"}'::jsonb
            WHERE id = $1 AND status = 'paused' AND settings->>'resumeTo' = 'done'`,
          [projectId],
        )
        await appendStudioEvent(c, projectId, 'music.requested', {
          providerId,
          trackId,
          message: '正在换配乐。',
        })
      })
      kick(projectId)
      return { queued: true }
    },
    async setMusicEdit(userId, projectId, body) {
      let edit: MusicEdit
      try {
        edit = validateMusicEdit(body)
      } catch (err) {
        if (err instanceof ComposeSpecError) throw new HttpError(400, 'BAD_REQUEST', err.message)
        throw err
      }
      const r = await pool.query(
        `UPDATE studio_projects SET settings = settings || jsonb_build_object('musicEdit', $3::jsonb)
                -- paused after a compose finished: resume to the director with the new edit (code r2 P1)
                || CASE WHEN status = 'paused' AND settings->>'resumeTo' = 'done'
                        THEN '{"resumeTo":"running"}'::jsonb ELSE '{}'::jsonb END,
                -- A finished film goes back to the director with the new edit (free re-compose).
                status = CASE WHEN status = 'done' THEN 'running' ELSE status END,
                rev = rev + 1, updated_at = NOW()
          WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL AND status NOT IN ('canceled','failed')`,
        [projectId, userId, JSON.stringify(edit)],
      )
      if (r.rowCount !== 1) {
        const exists = await pool.query(
          'SELECT 1 FROM studio_projects WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL',
          [projectId, userId],
        )
        if (!exists.rowCount) throw notFound()
        throw new HttpError(409, 'STUDIO_BAD_TRANSITION', 'the project no longer takes edits')
      }
      kick(projectId)
      return edit
    },
    async useVoiceForNarration(userId, assetId) {
      const projectId = await inTx(pool, async (c) => {
        const r = await c.query<{ project_id: string; voice_id: string | null; pstatus: string }>(
          `SELECT a.project_id::text AS project_id, a.voice_id, p.status AS pstatus
             FROM studio_assets a JOIN studio_projects p ON p.id = a.project_id
            WHERE a.id::text = $1 AND a.user_id = $2 AND a.kind = 'voice' AND p.deleted_at IS NULL
            FOR UPDATE OF p`,
          [assetId, userId],
        )
        const a = r.rows[0]
        if (!a) throw notFound()
        if (!a.voice_id)
          throw new HttpError(409, 'STUDIO_VOICE_NOT_READY', 'the voice is not ready yet')
        if (['done', 'canceled', 'failed'].includes(a.pstatus)) {
          throw new HttpError(409, 'STUDIO_BAD_TRANSITION', `cannot change a ${a.pstatus} project`)
        }
        await c.query(
          `UPDATE studio_assets SET locked = (id::text = $2) WHERE project_id = $1 AND kind = 'voice'`,
          [a.project_id, assetId],
        )
        await c.query(
          `UPDATE studio_projects
              SET settings = jsonb_set(settings, '{narration}', COALESCE(settings->'narration', '{}'::jsonb) || jsonb_build_object('voiceId', $2::text)),
                  rev = rev + 1, updated_at = NOW()
            WHERE id = $1`,
          [a.project_id, a.voice_id],
        )
        await appendStudioEvent(c, a.project_id, 'voice.narration', {
          assetId,
          message: '旁白改用这个音色；还没配的台词会用它。',
        })
        return a.project_id
      })
      kick(projectId)
      return { projectId }
    },
    async creative(uid, projectId, body, place) {
      if (!place) await deps?.creative?.prepareSound?.(uid)
      const result = await inTx(pool, (c) =>
        place
          ? placeCreative(c, deps, uid, projectId, body)
          : queueCreative(c, deps, uid, projectId, body),
      )
      if (place) kick(projectId)
      return result
    },
    async generateFlow(userId, projectId, body) {
      // The durable generation queue is picked up by the normal worker, also in drafts.
      return inTx(pool, (c) => queueStudioFlow(c, deps, userId, projectId, body))
    },
    async applyFlow(userId, projectId, body) {
      const result = await inTx(pool, (c) =>
        applyStudioFlow(c, userId, projectId, body, selectTakeLocked),
      )
      kick(projectId)
      return result
    },
    async selectTake(userId, takeId) {
      const projectId = await inTx(pool, async (c) => {
        return selectTakeLocked(c, userId, takeId)
      })
      kick(projectId)
      return { projectId }
    },
    async sendDirectorMessage(userId, projectId, body) {
      const rawText = typeof body.text === 'string' ? body.text.trim() : ''
      if (!rawText || rawText.length > 2000) {
        throw new HttpError(400, 'BAD_REQUEST', 'text must be 1..2000 chars')
      }
      const rawShotId = body.targetShotId
      let targetShotId: string | null = null
      if (rawShotId !== undefined && rawShotId !== null && rawShotId !== '') {
        if (
          typeof rawShotId !== 'string' ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawShotId)
        ) {
          throw new HttpError(400, 'BAD_REQUEST', 'targetShotId must be a valid shot id')
        }
        targetShotId = rawShotId
      }
      const result = await inTx(pool, async (c) => {
        const r = await c.query<{ status: string }>(
          `SELECT status FROM studio_projects
            WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL FOR UPDATE`,
          [projectId, userId],
        )
        const p = r.rows[0]
        if (!p) throw notFound()
        if (['done', 'canceled', 'failed'].includes(p.status)) {
          throw new HttpError(
            409,
            'STUDIO_BAD_TRANSITION',
            `cannot message director on a ${p.status} project`,
          )
        }
        if (targetShotId) {
          const shot = await c.query(
            'SELECT 1 FROM studio_shots WHERE id = $1 AND project_id = $2',
            [targetShotId, projectId],
          )
          if (!shot.rowCount) {
            throw new HttpError(400, 'BAD_REQUEST', 'targetShotId must belong to this project')
          }
        }
        const count = await c.query<{ n: string }>(
          'SELECT COUNT(*)::text AS n FROM studio_annotations WHERE project_id = $1',
          [projectId],
        )
        if (Number(count.rows[0]?.n ?? 0) >= MAX_ANNOTATIONS_PER_PROJECT) {
          throw new HttpError(409, 'ANNOTATION_LIMIT', 'too many annotations on this project')
        }
        const held = await reserveDirectorStep(c, deps?.qa, projectId)
        if (held === 'unpriced') {
          throw new HttpError(503, 'DIRECTOR_UNPRICED', '导演模型暂时没法估价，稍后再试。')
        }
        if (held === 'budget') {
          throw notFound()
        }
        const annotationId = randomUUID()
        await c.query(
          `INSERT INTO studio_annotations(id, project_id, target_kind, target_id, take_id, author, kind, text, status)
           VALUES ($1, $2, $3, $4, NULL, 'user', 'text', $5, 'sent')`,
          [
            annotationId,
            projectId,
            targetShotId ? 'shot' : 'project',
            targetShotId ?? projectId,
            rawText,
          ],
        )
        const inflight = await c.query<{ n: string }>(
          `SELECT COUNT(*)::text AS n FROM studio_tasks
            WHERE project_id = $1 AND kind = 'interpret' AND status IN ('queued','leased')`,
          [projectId],
        )
        const enq = await enqueueStudioTask(c, {
          projectId,
          kind: 'interpret',
          idempotencyKey: `interpret:${annotationId}:0`,
          payload: { annotationId, booked: '0' },
          reservedCredits: held.est,
          runAfterSeconds: Number(inflight.rows[0]?.n ?? 0) >= MAX_INTERPRET_INFLIGHT ? 15 : 0,
        })
        if (!enq.created && held.est > 0n) {
          await c.query(
            'UPDATE studio_projects SET reserved_credits = GREATEST(0, reserved_credits - $2) WHERE id = $1',
            [projectId, held.est.toString()],
          )
        }
        const preview = rawText.length > 200 ? `${rawText.slice(0, 200)}…` : rawText
        const eventId = await appendStudioEvent(c, projectId, 'director.message', {
          annotationId,
          ...(targetShotId ? { targetShotId } : {}),
          message: `你对导演说：${preview}`,
        })
        return { eventId, annotationId, taskId: enq.id }
      })
      kick(projectId)
      return result
    },
  }
}

/** Both routes must use identical owner, version and project transition semantics. */
async function selectTakeLocked(c: PoolClient, userId: string, takeId: string): Promise<string> {
  const r = await c.query<{
    project_id: string
    owner_kind: string
    owner_id: string
    status: string
    blob_sha: string | null
    pstatus: string
    reason: string | null
  }>(
    `SELECT t.project_id::text AS project_id, t.owner_kind, t.owner_id::text AS owner_id, t.status, t.blob_sha,
            p.status AS pstatus, p.settings->>'awaitingReason' AS reason
       FROM studio_takes t JOIN studio_projects p ON p.id = t.project_id
      WHERE t.id = $1 AND p.user_id = $2 AND p.deleted_at IS NULL
      FOR UPDATE OF p`,
    [takeId, userId],
  )
  const t = r.rows[0]
  if (!t) throw notFound()
  if (t.status !== 'succeeded' || !t.blob_sha)
    throw new HttpError(409, 'STUDIO_TAKE_NOT_READY', 'only a finished take can be chosen')
  if (['done', 'canceled', 'failed'].includes(t.pstatus)) {
    throw new HttpError(409, 'STUDIO_BAD_TRANSITION', `cannot change a ${t.pstatus} project`)
  }
  if (t.owner_kind === 'shot_video') {
    await c.query(
      `UPDATE studio_shots SET active_take_id = $2, status = 'ready', spec = spec - 'frameTakeId' WHERE id = $1`,
      [t.owner_id, takeId],
    )
  } else if (t.owner_kind === 'shot_frame') {
    // A frame is only the start of a new video (plan r1 P1-3): the shot goes back to work.
    // The pick is the user's retry: like an annotation's redo it opens a new video window
    // (redo.video = next version), so a provider that failed this shot's earlier videos is
    // tried again instead of excluded for good — the only video provider (Muse) once failed
    // left the shot unable to ever get a video (INC-20261027-STUDIO-RETRY-PROVIDER-EXCLUDED).
    await c.query(
      `UPDATE studio_shots
          SET status = 'generating', active_take_id = NULL,
              spec = jsonb_set(spec, '{frameTakeId}', to_jsonb($2::text))
                || jsonb_build_object('redo', COALESCE(spec->'redo', '{"frame":0}'::jsonb)
                     || jsonb_build_object('video', (SELECT COALESCE(MAX(version), 0) + 1 FROM studio_takes
                                                      WHERE owner_kind = 'shot_video' AND owner_id = $1)))
        WHERE id = $1`,
      [t.owner_id, takeId],
    )
  } else if (t.owner_kind === 'line') {
    await c.query(`UPDATE studio_lines SET active_take_id = $2, status = 'ready' WHERE id = $1`, [
      t.owner_id,
      takeId,
    ])
  } else if (t.owner_kind === 'bible') {
    await c.query('UPDATE studio_assets SET blob_sha = $2, locked = TRUE WHERE id = $1', [
      t.owner_id,
      t.blob_sha,
    ])
  } else {
    throw new HttpError(409, 'STUDIO_BAD_TRANSITION', 'this take cannot be chosen yet')
  }
  // Picking a version while the project is waiting on a provider outage is the same
  // continuation as approve(): acknowledge those failures first. Otherwise decide()
  // sees an older shot's unacked MUSE_BRIDGE_LOST and pauses again before the new
  // video is queued (the pick already opened a fresh window on this shot only).
  if (t.pstatus === 'awaiting_user' && t.reason === 'provider_failure') {
    await c.query(
      `UPDATE studio_takes SET meta = meta || '{"providerFailureAcknowledged":true}'::jsonb
        WHERE project_id = $1 AND status = 'failed' AND error_code = ANY($2::text[])`,
      [t.project_id, PAUSE_PROVIDER_CODES],
    )
  }
  // A new choice returns composition to the director, which dispatches any replacement
  // video before composing again. Keep budget/plan approval and user pauses intact.
  await c.query(
    `UPDATE studio_projects SET status = 'running', settings = settings - 'awaitingReason', rev = rev + 1, updated_at = NOW()
      WHERE id = $1 AND (status = 'composing' OR (status = 'awaiting_user'
        AND settings->>'awaitingReason' IN ('needs_user', 'compose_pending', 'provider_failure')))`,
    [t.project_id],
  )
  await c.query(
    `UPDATE studio_projects SET settings = settings || '{"resumeTo":"running"}'::jsonb
      WHERE id = $1 AND status = 'paused' AND settings->>'resumeTo' = 'composing'`,
    [t.project_id],
  )
  await appendStudioEvent(c, t.project_id, 'take.selected', {
    takeId,
    ownerKind: t.owner_kind,
    ownerId: t.owner_id,
    message: '已采用你选的版本。',
  })
  return t.project_id
}
