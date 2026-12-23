import { failCreative, runCreative } from './creativeStudio.js'
// OCV5-591 A2-1a — task executors. Every final write happens in one transaction that first proves
// the lease is still ours (owner + epoch); a worker that lost its lease commits nothing and the new
// holder redoes the step. Provider calls are idempotent per exec_request_id (A2-0), so a redo never
// pays twice; what was actually charged is booked against payload.booked (plan r3 §4).

import { readFile } from 'node:fs/promises'
import type { Pool, PoolClient } from 'pg'

import { MUSE_SOURCE_FAILED_TEXT, isMuseSourceFailure } from '../providers/museFailures.js'
import type { ProviderRegistry } from '../providers/registry.js'
import { MediaProviderError, type MediaRequest, type MediaResult } from '../providers/types.js'
import { type StudioTask, finishStudioTask, retryStudioTask } from '../queue.js'
import { appendStudioEvent } from '../store.js'
import { bookTaskCharge, overBudget } from './budget.js'
import { composePayload, failCompose, runCompose } from './compose.js'
import { bookDirectorCharge, resettleStored } from './directorCharge.js'
import { directorModelOf } from './directorModel.js'
import {
  type ExecuteDeps,
  type GenPayload,
  estimatePlan,
  genPayload,
  projectOf,
} from './executeHelpers.js'
import { LeaseLostError, withLease } from './lease.js'
import { buildModerationPrompt, moderationOutcome, parseModeration } from './moderation.js'
import {
  PlanParseError,
  type StudioPlan,
  buildPlanPrompt,
  parsePlan,
} from './plan.js'
import {
  flowCandidateFailure,
  pausesProvider,
  providerPauseMessage,
  waitsForProvider,
} from './providerFailure.js'
import { qaGates } from './qa.js'
import { failInterpret, runInterpret } from './runInterpret.js'
import { failQa, runQa } from './runQa.js'
import { executeWorkflowNodeTask, failWorkflowNodeTask } from '../workflow/runner.js'

export const MAX_PROVIDER_ATTEMPTS = 3
export const MAX_TASK_CLAIMS = 6
export const MAX_SHOT_SEC = 10
const PLAN_DELTA_FLUSH_MS = 500
const PLAN_DELTA_MIN_CHARS = 48

export { LeaseLostError, estimatePlan, type ExecuteDeps }

// ── plan ────────────────────────────────────────────────────────────────────────────────────────

/**
 * Brief moderation (plan §1.6, platform-paid, stored per request id so a re-claim never re-asks).
 * Returns false when the project stops here: a clear violation fails it; an unsure brief without
 * visual QA to back it up returns it to draft so the user can change it.
 */
async function moderateBrief(
  deps: ExecuteDeps,
  task: StudioTask,
  p: NonNullable<Awaited<ReturnType<typeof projectOf>>>,
  signal: AbortSignal,
): Promise<boolean> {
  const requestId = `${task.execRequestId}:mod`
  const stored = await deps.pool.query<{ output: { text?: string } }>(
    'SELECT output FROM studio_step_results WHERE request_id = $1',
    [requestId],
  )
  let text = typeof stored.rows[0]?.output?.text === 'string' ? stored.rows[0].output.text : null
  if (text === null && deps.grok) {
    try {
      text = (
        await deps.grok({
          userId: BigInt(p.user_id),
          containerId: null,
          requestId,
          attempt: Math.max(0, task.attempts - 1),
          prompt: buildModerationPrompt(p.brief),
          billTo: 'platform',
          signal,
          onResult: async (r) => {
            await deps.pool.query(
              `INSERT INTO studio_step_results(request_id, user_id, task_id, output)
               VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT (request_id) DO NOTHING`,
              [requestId, p.user_id, task.id, JSON.stringify({ text: r.text, model: r.model })],
            )
          },
        })
      ).text
    } catch {
      text = null // unavailable: decided below like an unsure verdict
    }
  }
  signal.throwIfAborted()
  const m = text === null ? { verdict: 'unavailable' as const, reason: '' } : parseModeration(text)
  const outcome = moderationOutcome(m.verdict, deps.qa?.enabled === true)
  if (outcome === 'plan') {
    if (m.verdict !== 'pass') {
      await appendStudioEvent(deps.pool, task.projectId, 'brief.moderation_deferred', {
        message: '需求审核没能给出明确结论，之后每一版画面都会再做内容审核。',
      })
    }
    return true
  }
  await withLease(deps.pool, task, async (c) => {
    await finishStudioTask(c, task, { status: 'done', error: `brief moderation: ${m.verdict}` })
    await c.query(
      `UPDATE studio_projects SET status = $2, settings = settings || jsonb_build_object('moderation', $3::text),
              rev = rev + 1, updated_at = NOW() WHERE id = $1 AND status = 'planning'`,
      [task.projectId, outcome === 'fail' ? 'failed' : 'draft', m.verdict],
    )
    await appendStudioEvent(c, task.projectId, 'brief.moderation', {
      verdict: m.verdict,
      message:
        outcome === 'fail'
          ? `需求未通过内容审核${m.reason ? `：${m.reason}` : ''}，不能制作。`
          : `需求可能不合规${m.reason ? `（${m.reason}）` : ''}，请修改后再开始。`,
    })
    await bookDirectorCharge(deps.pool, task, c, BigInt(p.user_id))
  })
  return false
}

async function runPlan(deps: ExecuteDeps, task: StudioTask, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  const p = await projectOf(deps.pool, task.projectId)
  if (!p) {
    await withLease(deps.pool, task, async (c) => {
      await bookDirectorCharge(deps.pool, task, c, null)
      await finishStudioTask(c, task, { status: 'canceled', error: 'project gone' })
    })
    return
  }
  const user = { id: p.user_id }
  const available = {
    image:
      deps.providers.candidates('image', 'image.generate', user, { includeOffline: true }).length >
      0,
    video:
      deps.providers.candidates('video', 'video.from_image', user, { includeOffline: true })
        .length > 0,
    voice:
      deps.providers.candidates('voice', 'voice.tts', user, { includeOffline: true }).length > 0,
    music:
      p.settings.finishMode === 'auto' ||
      deps.providers.candidates('music', 'music.generate', user, { includeOffline: true }).length >
        0,
  }
  const voices = available.voice ? await deps.systemVoices().catch(() => []) : []
  const input = {
    brief: p.brief,
    autoFinish: p.settings.finishMode === 'auto',
    aspect: p.aspect,
    targetSec: p.target_sec,
    available: { ...available, voice: available.voice && voices.length > 0 },
    voices,
  }

  // A2-1b-1: the brief is moderated before anything is planned or generated (D7).
  if (!(await moderateBrief(deps, task, p, signal))) return

  // A stored answer (an earlier attempt got it, then lost its lease) is reused, never re-asked.
  const stored = await deps.pool.query<{
    output: { text?: string; usage?: unknown; requestId?: string }
  }>('SELECT output FROM studio_step_results WHERE request_id = $1', [task.execRequestId])
  let answer = typeof stored.rows[0]?.output?.text === 'string' ? stored.rows[0].output.text : null
  if (answer !== null) {
    await resettleStored(deps, BigInt(p.user_id), stored.rows[0]?.output, 'PLAN_BILLING')
  }
  if (answer === null) {
    if (!deps.grok)
      throw new MediaProviderError('PLANNER_UNAVAILABLE', false, 'planner is not configured')
    let seq = 0
    let deltaBuf = ''
    let lastFlushAt = Date.now()
    const flushPlanDelta = async () => {
      if (!deltaBuf) return
      const chunk = deltaBuf
      deltaBuf = ''
      lastFlushAt = Date.now()
      signal.throwIfAborted()
      await withLease(deps.pool, task, async (c) => {
        const status = await c.query<{ status: string }>(
          'SELECT status FROM studio_projects WHERE id = $1 FOR UPDATE',
          [task.projectId],
        )
        signal.throwIfAborted()
        if (status.rows[0]?.status !== 'planning') throw new LeaseLostError()
        await appendStudioEvent(c, task.projectId, 'plan.delta', {
          taskId: task.id,
          requestId: task.execRequestId,
          attempt: task.attempts,
          leaseEpoch: task.epoch,
          seq: ++seq,
          delta: chunk,
        })
      })
    }
    const res = await deps.grok({
      userId: BigInt(p.user_id),
      containerId: null,
      requestId: task.execRequestId,
      attempt: Math.max(0, task.attempts - 1),
      prompt: buildPlanPrompt(input),
      model: directorModelOf(p.settings),
      // The user chose this model: their permission is checked and their ledger pays its price.
      billTo: 'user',
      signal,
      onDelta: async (delta) => {
        signal.throwIfAborted()
        deltaBuf += delta
        if (deltaBuf.length >= PLAN_DELTA_MIN_CHARS || Date.now() - lastFlushAt >= PLAN_DELTA_FLUSH_MS) {
          await flushPlanDelta()
        }
      },
      onResult: async (r) => {
        await flushPlanDelta()
        signal.throwIfAborted()
        await deps.pool.query(
          `INSERT INTO studio_step_results(request_id, user_id, task_id, output)
           VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT (request_id) DO NOTHING`,
          [
            task.execRequestId,
            p.user_id,
            task.id,
            JSON.stringify({
              text: r.text,
              model: r.model,
              usage: r.usage,
              requestId: r.requestId,
            }),
          ],
        )
      },
    })
    await flushPlanDelta()
    answer = res.text
  }

  let plan: StudioPlan
  try {
    plan = parsePlan(answer, input)
  } catch (err) {
    if (!(err instanceof PlanParseError)) throw err
    await withLease(deps.pool, task, async (c) => {
      await c.query('DELETE FROM studio_step_results WHERE request_id = $1', [task.execRequestId])
      if (task.attempts < 2) {
        // One more try with a fresh answer. The failed attempt stays on the ledger and is booked when the task ends.
        await retryStudioTask(c, task, {
          delaySeconds: 2,
          error: `plan invalid: ${err.issues.join('; ')}`.slice(0, 500),
        })
        return
      }
      await finishStudioTask(c, task, { status: 'failed', error: 'plan invalid twice' })
      await c.query(
        `UPDATE studio_projects SET status = 'draft', settings = settings || '{"planFailed":true}'::jsonb,
                rev = rev + 1, updated_at = NOW() WHERE id = $1 AND status = 'planning'`,
        [task.projectId],
      )
      await appendStudioEvent(c, task.projectId, 'plan.failed', {
        message: '分镜方案没写好，可以改一下需求再开拍。',
      })
      await bookDirectorCharge(deps.pool, task, c, BigInt(p.user_id))
    })
    return
  }

  const estimate = estimatePlan(plan, deps.providers, user, p.aspect, p.settings)
  await withLease(deps.pool, task, async (c) => {
    signal.throwIfAborted()
    const status = await c.query<{ status: string }>(
      'SELECT status FROM studio_projects WHERE id = $1 FOR UPDATE',
      [task.projectId],
    )
    if (status.rows[0]?.status !== 'planning') {
      await bookDirectorCharge(deps.pool, task, c, BigInt(p.user_id))
      await finishStudioTask(c, task, { status: 'canceled', error: 'project left planning' })
      return
    }
    await c.query('DELETE FROM studio_lines WHERE project_id = $1', [task.projectId])
    await c.query('DELETE FROM studio_shots WHERE project_id = $1', [task.projectId])
    await c.query(
      `DELETE FROM studio_assets WHERE project_id = $1 AND kind IN ('character','scene','style')`,
      [task.projectId],
    )
    if (plan.shots.length > 0) {
      const insertedShots = await c.query<{ ordinal: number; id: string }>(
        `INSERT INTO studio_shots(id, project_id, ordinal, spec)
         SELECT gen_random_uuid(), $1, u.ordinal, u.spec
           FROM unnest($2::int[], $3::jsonb[]) AS u(ordinal, spec)
         RETURNING ordinal, id::text AS id`,
        [
          task.projectId,
          plan.shots.map((_, i) => i),
          plan.shots.map((s) =>
            JSON.stringify({
              title: s.title,
              framing: s.framing,
              action: s.action,
              durationSec: s.durationSec,
            }),
          ),
        ],
      )
      const shotIdByOrdinal = new Map(insertedShots.rows.map((r) => [r.ordinal, r.id]))
      const dialogueRows = plan.shots.flatMap((s, i) =>
        s.dialogue ? [{ shotId: shotIdByOrdinal.get(i)!, text: s.dialogue }] : [],
      )
      if (dialogueRows.length > 0) {
        await c.query(
          `INSERT INTO studio_lines(id, project_id, shot_id, ordinal, text, emotion, speed)
           SELECT gen_random_uuid(), $1, u.shot_id, u.ordinal, u.text, $2, $3
             FROM unnest($4::uuid[], $5::int[], $6::text[]) AS u(shot_id, ordinal, text)`,
          [
            task.projectId,
            plan.narration?.emotion ?? null,
            plan.narration?.speed ?? null,
            dialogueRows.map((d) => d.shotId),
            dialogueRows.map((_, idx) => idx),
            dialogueRows.map((d) => d.text),
          ],
        )
      }
    }
    if (plan.bible.length > 0) {
      await c.query(
        `INSERT INTO studio_assets(id, project_id, user_id, kind, name, descriptor)
         SELECT gen_random_uuid(), $1, $2, u.kind, u.name, u.descriptor
           FROM unnest($3::text[], $4::text[], $5::text[]) AS u(kind, name, descriptor)`,
        [
          task.projectId,
          p.user_id,
          plan.bible.map((b) => b.kind),
          plan.bible.map((b) => b.name),
          plan.bible.map((b) => b.descriptor),
        ],
      )
    }
    const fits = estimate <= BigInt(p.budget_credits)
    const next = p.autonomy === 'max' && fits ? 'running' : 'awaiting_user'
    const reason = next === 'running' ? null : fits ? 'approve_plan' : 'budget'
    await c.query(
      `UPDATE studio_projects
          SET status = $2, title = CASE WHEN title = '' THEN $3 ELSE title END,
              settings = settings || jsonb_build_object('filmTitle',$3::text,'narration', $4::jsonb, 'music', $5::jsonb,
                                                        'estimateCredits', $6::text, 'awaitingReason', $7::text),
              rev = rev + 1, updated_at = NOW()
        WHERE id = $1`,
      [
        task.projectId,
        next,
        plan.title,
        JSON.stringify(plan.narration),
        JSON.stringify(plan.music),
        estimate.toString(),
        reason,
      ],
    )
    await appendStudioEvent(c, task.projectId, 'plan.ready', {
      shots: plan.shots.length,
      estimateCredits: estimate.toString(),
      message: `分镜方案写好了：${plan.shots.length} 个镜头，预估 ${estimate} 积分${next === 'running' ? '，开始生成' : fits ? '，等你确认' : '，超出预算，等你调整'}。`,
    })
    await bookDirectorCharge(deps.pool, task, c, BigInt(p.user_id))
    await finishStudioTask(c, task, { status: 'done' })
  })
}

// ── generation ──────────────────────────────────────────────────────────────────────────────────

/** Owner side effects of a succeeded take (bible locks, video adopts, line ready, long lines stretch). */
async function adopt(
  c: PoolClient,
  projectId: string,
  g: GenPayload,
  takeId: string,
  sha: string | null,
  out: MediaResult,
  /** A2-1b-1: QA judges this take first; runQa adopts it if it passes. */
  gated = false,
  storedOutputs: Array<{
    idx: number
    sha: string
    mime: string
    bytes: number
    name?: string
    layerIndex?: number
  }> = [],
): Promise<void> {
  const voiceId = typeof out.meta?.voiceId === 'string' ? out.meta.voiceId : null
  if (g.ownerKind === 'bible' && voiceId) {
    // A designed / cloned voice keeps its id and preview; "use as narration" is the user's call.
    await c.query(
      'UPDATE studio_assets SET voice_id = $2, blob_sha = COALESCE($3, blob_sha) WHERE id = $1 AND project_id = $4',
      [g.ownerId, voiceId, sha, projectId],
    )
    await appendStudioEvent(c, projectId, 'voice.created', {
      assetId: g.ownerId,
      message: '新音色已就绪，可以试听，也可以设为旁白。',
    })
  } else if (g.ownerKind === 'bible' && g.request.flow) {
    // An explicit Flow experiment is a reference, never a cast/scene lock or an auto-pick.
    const includeOutputs =
      storedOutputs.length > 1 ||
      g.request.flow.mode === 'layers' ||
      g.request.flow.mode === 'svg'
    const patchMeta = {
      mime: out.outputs[0]?.mime,
      ...(includeOutputs ? { outputs: storedOutputs } : {}),
    }
    await c.query(
      `UPDATE studio_assets SET blob_sha = $2, meta = meta || $4::jsonb
        WHERE id = $1 AND project_id = $3 AND kind = 'reference' AND meta->>'source' = 'google_flow'`,
      [g.ownerId, sha, projectId, JSON.stringify(patchMeta)],
    )
  } else if (g.ownerKind === 'bible') {
    if (gated) return
    await c.query(
      'UPDATE studio_assets SET blob_sha = $2, locked = TRUE WHERE id = $1 AND project_id = $3',
      [g.ownerId, sha, projectId],
    )
  } else if (g.ownerKind === 'shot_video') {
    // Only while the shot still waits for this video: not after the user chose another take, not
    // when a long line sent it to the user, not when a different first frame was picked since.
    // A declined video stays a finished version the user can choose.
    if (gated) return
    const first = g.request.inputs?.find((i) => i.role === 'first_frame')?.blobSha ?? null
    await c.query(
      `UPDATE studio_shots s SET active_take_id = $2, status = 'ready', spec = s.spec - 'frameTakeId'
        WHERE s.id = $1 AND s.project_id = $3 AND s.status IN ('generating', 'qa')
          -- A2-1b-2: a shot redone from an annotation takes only a video made for the redo.
          AND (SELECT version FROM studio_takes WHERE id = $2) >= COALESCE((s.spec->'redo'->>'video')::int, 0)
          AND (NOT s.spec ? 'frameTakeId'
               OR EXISTS (SELECT 1 FROM studio_takes f
                           WHERE f.id::text = s.spec->>'frameTakeId' AND f.blob_sha = $4))`,
      [g.ownerId, takeId, projectId, first],
    )
  } else if (g.ownerKind === 'line') {
    // Never an older voice take over a newer one (A2-1b-2: a line re-voiced meanwhile).
    await c.query(
      `UPDATE studio_lines l SET active_take_id = $2, status = 'ready'
        WHERE l.id = $1 AND l.project_id = $3
          AND NOT EXISTS (SELECT 1 FROM studio_takes cur, studio_takes mine
                           WHERE cur.id = l.active_take_id AND mine.id = $2 AND cur.version > mine.version)`,
      [g.ownerId, takeId, projectId],
    )
    const ms = out.outputs[0]?.durationMs
    if (typeof ms === 'number' && ms > 0) {
      const shot = await c.query<{ id: string; ordinal: number; dur: number | null }>(
        `SELECT s.id::text AS id, s.ordinal, (s.spec->>'durationSec')::float8 AS dur
           FROM studio_lines l JOIN studio_shots s ON s.id = l.shot_id WHERE l.id = $1 FOR UPDATE OF s`,
        [g.ownerId],
      )
      const sh = shot.rows[0]
      const need = Math.round((ms / 1000 + 0.3) * 10) / 10
      // No new paid take or artificial timeline growth for a minor overrun: the
      // compositor fits the actual narration against the shorter of plan and clip.
      if (sh && sh.dur !== null && need > sh.dur && ms / 1000 > (sh.dur - 0.2) * 1.12) {
        if (need <= MAX_SHOT_SEC) {
          await c.query(
            `UPDATE studio_shots SET spec = jsonb_set(spec, '{durationSec}', to_jsonb($2::float8)) WHERE id = $1`,
            [sh.id, need],
          )
          await appendStudioEvent(c, projectId, 'shot.extended', {
            shotId: sh.id,
            lineId: g.ownerId,
            message: `#${sh.ordinal + 1} 台词比画面长 ${(need - sh.dur).toFixed(1)}s，已自动把镜头延长到 ${need}s`,
          })
        } else {
          await c.query(`UPDATE studio_shots SET status = 'needs_user' WHERE id = $1`, [sh.id])
          await appendStudioEvent(c, projectId, 'shot.needs_user', {
            shotId: sh.id,
            message: `#${sh.ordinal + 1} 的台词有 ${need}s，超过一个镜头能延长的长度，需要你改短台词或拆成两个镜头。`,
          })
        }
      }
    }
  } else if (g.ownerKind === 'music') {
    // The project's soundtrack (OCV5-591 M1): the newest chosen track wins. Takes are versioned in
    // the order the user chose them, so a slower, older choice finishing last never replaces a newer
    // one (code r1 P1). Its licence snapshot is in the take's meta; the edit stays as the user set it.
    const adopted = await c.query(
      `UPDATE studio_projects p SET settings = p.settings || jsonb_build_object('musicTakeId', $2::text),
              rev = p.rev + 1, updated_at = NOW()
        WHERE p.id = $1
          AND NOT EXISTS (SELECT 1 FROM studio_takes cur, studio_takes mine
                           WHERE cur.id::text = p.settings->>'musicTakeId' AND mine.id = $2::uuid
                             AND cur.version > mine.version)`,
      [projectId, takeId],
    )
    if (adopted.rowCount) {
      await appendStudioEvent(c, projectId, 'music.selected', {
        takeId,
        message: '配乐换成了你选的曲子。',
      })
    }
  }
  // shot_frame: nothing to adopt — the next advance starts the video from it.
}

async function runGen(deps: ExecuteDeps, task: StudioTask, signal: AbortSignal): Promise<void> {
  const g = genPayload(task)
  const p = await projectOf(deps.pool, task.projectId)
  const provider = deps.providers.get(g.providerId)
  if (!p || !provider) {
    await failGen(
      deps,
      task,
      g,
      new MediaProviderError('PROVIDER_UNAVAILABLE', false, 'provider or project gone'),
    )
    return
  }
  const userId = BigInt(p.user_id)
  if (task.failover) {
    await failGen(
      deps,
      task,
      g,
      new MediaProviderError(
        'PROVIDER_OFFLINE',
        false,
        'provider stayed offline past its deadline',
      ),
    )
    return
  }
  await deps.pool.query(
    `UPDATE studio_takes SET status = 'running' WHERE id = $1 AND status = 'queued'`,
    [g.takeId],
  )
  let result: MediaResult
  try {
    result = await provider.run(
      {
        userId,
        execRequestId: task.execRequestId,
        maxCostCredits: task.reservedCredits,
        signal,
        readInput: async (sha) => {
          const f = await deps.blobs.open(userId, sha)
          if (!f)
            throw new MediaProviderError('INPUT_MISSING', false, 'input blob is not available')
          return readFile(f.path)
        },
      },
      g.request,
    )
  } catch (err) {
    if (signal.aborted) throw new LeaseLostError()
    const e =
      err instanceof MediaProviderError
        ? err
        : new MediaProviderError('PROVIDER_ERROR', false, (err as Error).message ?? 'error')
    if (waitsForProvider(e.code)) {
      await waitForOriginal(deps, task)
      return
    }
    if (pausesProvider(e.code)) {
      await failGen(deps, task, g, e, userId, provider)
      return
    }
    if (e.retryable && task.attempts < MAX_PROVIDER_ATTEMPTS) {
      await withLease(deps.pool, task, async (c) => {
        await retryStudioTask(c, task, {
          delaySeconds: 30 * 2 ** (task.attempts - 1),
          error: `${e.code}: ${e.message}`,
        })
      })
      return
    }
    await failGen(deps, task, g, e, userId, provider)
    return
  }
  const out = result.outputs[0]
  const newVoice = typeof result.meta?.voiceId === 'string' ? result.meta.voiceId : null
  if (!out && !newVoice) {
    await failGen(
      deps,
      task,
      g,
      new MediaProviderError('NO_OUTPUT', false, 'provider returned nothing'),
      userId,
      provider,
    )
    return
  }
  // Blob first (outside the lease transaction): a lost lease leaves an orphan ref the GC reclaims.
  // A new voice may come without preview audio; its voice id alone is the result then.
  const storedOutputs: Array<{
    idx: number
    sha: string
    mime: string
    bytes: number
    name?: string
    layerIndex?: number
  }> = []
  for (let i = 0; i < result.outputs.length; i++) {
    const item = result.outputs[i]!
    const put = await deps.blobs.put({
      userId,
      mime: item.mime,
      maxBytes: item.bytes.length,
      source: item.bytes,
      ref: { kind: 'take', id: g.takeId },
    })
    storedOutputs.push({
      idx: i,
      sha: put.sha,
      mime: put.mime,
      bytes: put.bytes,
      ...(item.name ? { name: item.name } : {}),
      ...(item.layerIndex !== undefined ? { layerIndex: item.layerIndex } : {}),
    })
  }
  const stored = storedOutputs[0] ?? null
  // A2-1b-1: which takes QA judges before use; a gateable take QA does not judge says so.
  const gates = qaGates(deps)
  const gateable =
    (g.ownerKind === 'bible' && !newVoice && !g.request.flow) ||
    g.ownerKind === 'shot_frame' ||
    g.ownerKind === 'shot_video'
  const gated =
    gateable && gates[g.ownerKind as 'bible' | 'shot_frame' | 'shot_video'] === true && !!stored
  const skipped = gateable && !gated
  await withLease(deps.pool, task, async (c) => {
    await c.query(
      `UPDATE studio_takes
          SET status = 'succeeded', blob_sha = $2, cost_credits = $3, provider_ref = $4::jsonb,
              model = $5, meta = meta || $6::jsonb, finished_at = NOW(),
              qa = CASE WHEN $7::jsonb IS NULL THEN qa ELSE $7::jsonb END
        WHERE id = $1`,
      [
        g.takeId,
        stored?.sha ?? null,
        result.costCredits.toString(),
        JSON.stringify(result.providerRef),
        result.model.slice(0, 64),
        JSON.stringify({
          ...(result.meta ?? {}),
          ...(out?.durationMs ? { durationMs: out.durationMs } : {}),
        }),
        skipped
          ? JSON.stringify({
              skipped: true,
              reason: !deps.qa?.enabled ? 'off' : 'no_sandbox',
            })
          : null,
      ],
    )
    await adopt(c, task.projectId, g, g.takeId, stored?.sha ?? null, result, gated, storedOutputs)
    await bookTaskCharge(c, task, result.costCredits, { release: true })
    await appendStudioEvent(c, task.projectId, 'take.succeeded', {
      ownerKind: g.ownerKind,
      ownerId: g.ownerId,
      takeId: g.takeId,
      costCredits: result.costCredits.toString(),
    })
    if (result.overReservation || (await overBudget(c, task.projectId))) {
      await c.query(
        `UPDATE studio_projects SET status = 'paused', settings = settings || '{"pausedReason":"budget"}'::jsonb,
                rev = rev + 1 WHERE id = $1 AND status = 'running'`,
        [task.projectId],
      )
      await appendStudioEvent(c, task.projectId, 'budget.exceeded', {
        message: '实际费用超出了预算，已暂停。',
      })
    }
    await finishStudioTask(c, task, { status: 'done' })
  })
}

async function failGen(
  deps: ExecuteDeps,
  task: StudioTask,
  g: GenPayload,
  e: MediaProviderError,
  userId?: bigint,
  provider?: ReturnType<ProviderRegistry['get']>,
): Promise<void> {
  // Book whatever this execution did charge right away; late charges are caught by reconcile().
  // An unreadable ledger books nothing here (booked stays as it was); reconcile() catches up.
  const read =
    userId !== undefined && provider
      ? await provider.chargedFor(userId, task.execRequestId).catch(() => null)
      : 0n
  const booked = BigInt(String((task.payload as { booked?: unknown }).booked ?? '0'))
  const charged = read ?? booked
  await withLease(deps.pool, task, async (c) => {
    await c.query(
      `UPDATE studio_takes SET status = 'failed', error_code = $2, cost_credits = $3, finished_at = NOW() WHERE id = $1`,
      [g.takeId, e.code.replace(/[^A-Z0-9_]/g, '_').slice(0, 64) || 'FAILED', charged.toString()],
    )
    await bookTaskCharge(c, task, charged, { release: true })
    await appendStudioEvent(c, task.projectId, 'take.failed', {
      ownerKind: g.ownerKind,
      ownerId: g.ownerId,
      takeId: g.takeId,
      code: e.code,
      message: g.request.flow
        ? flowCandidateFailure(e.code)
        : pausesProvider(e.code)
          ? providerPauseMessage(e.code)
          : isMuseSourceFailure(g.providerId, g.request.op, e.code)
            ? `${MUSE_SOURCE_FAILED_TEXT}（${e.code}），会自动换下一个可用的服务。`
            : `${g.providerId} 失败（${e.code}），会自动换下一个可用的服务。`,
    })
    await finishStudioTask(c, task, { status: 'failed', error: `${e.code}: ${e.message}` })
  })
}

/** Paused projects keep their queued work for later; canceled / deleted ones drop it. */
async function gate(deps: ExecuteDeps, task: StudioTask): Promise<boolean> {
  const r = await deps.pool.query<{ status: string; deleted: boolean; reason: string | null }>(
    "SELECT status, deleted_at IS NOT NULL AS deleted, settings->>'awaitingReason' AS reason FROM studio_projects WHERE id = $1",
    [task.projectId],
  )
  const p = r.rows[0]
  // An export-format switch re-composes a finished project (plan §1); everything else stops at done.
  // A2-1b-2: interpreting an annotation only reads; executing it reopens the project itself.
  const exportOfDone =
    p?.status === 'done' &&
    ((task.kind === 'compose' && composePayload(task).reason === 'export') ||
      task.kind === 'interpret' ||
      task.kind === 'creative' ||
      task.kind === 'workflow_node')
  if (
    !p ||
    p.deleted ||
    p.status === 'canceled' ||
    (p.status === 'failed' && task.kind !== 'workflow_node') ||
    (p.status === 'done' && !exportOfDone)
  ) {
    const composeTake = task.kind === 'compose' ? composePayload(task).takeId : undefined
    const owner = composeTake
      ? (
          await deps.pool.query<{ user_id: string }>(
            'SELECT user_id::text AS user_id FROM studio_projects WHERE id = $1',
            [task.projectId],
          )
        ).rows[0]
      : undefined
    await withLease(deps.pool, task, async (c) => {
      if (composeTake) {
        if (owner)
          await deps.blobs.dropRefs(BigInt(owner.user_id), { kind: 'final', id: composeTake }, c)
        await c.query(
          `UPDATE studio_takes SET status = 'canceled', finished_at = NOW() WHERE id = $1 AND status IN ('queued','running')`,
          [composeTake],
        )
      }
      if (task.kind === 'creative') {
        await c.query(
          "UPDATE studio_takes SET status='canceled',finished_at=NOW() WHERE id=$1 AND project_id=$2 AND status IN ('queued','running')",
          [task.payload.takeId, task.projectId],
        )
        if (task.reservedCredits > 0n) {
          const booked = BigInt(String((task.payload as { booked?: unknown }).booked ?? '0'))
          await bookTaskCharge(c, task, booked, { release: true })
        }
      }
      if (task.kind === 'gen') {
        const takeId = (task.payload as { takeId?: unknown }).takeId
        if (typeof takeId === 'string') {
          await c.query(
            `UPDATE studio_takes SET status = 'canceled', finished_at = NOW() WHERE id = $1 AND status IN ('queued','running')`,
            [takeId],
          )
        }
        await bookTaskCharge(c, task, 0n, { release: true })
      }
      // A2-1b-1: a QA task releases its reservation (a charge from a lost earlier attempt is
      // booked by reconcile()).
      if (task.kind === 'qa') {
        const booked = BigInt(String((task.payload as { booked?: unknown }).booked ?? '0'))
        await bookTaskCharge(c, task, booked, { release: true })
      }
      if (task.kind === 'workflow_node') {
        const pl = task.payload as { takeId?: unknown; nodeId?: unknown; booked?: unknown }
        if (typeof pl.takeId === 'string') {
          await c.query(
            `UPDATE studio_takes SET status = 'canceled', finished_at = NOW() WHERE id = $1 AND status IN ('queued','running')`,
            [pl.takeId],
          )
        }
        if (typeof pl.nodeId === 'string') {
          await c.query(
            `UPDATE studio_workflow_nodes SET status = 'canceled', progress = 0, progress_label = '项目已取消', updated_at = NOW()
              WHERE id = $1 AND project_id = $2 AND status IN ('queued','running')`,
            [pl.nodeId, task.projectId],
          )
        }
        if (task.reservedCredits > 0n) {
          const booked = BigInt(String(pl.booked ?? '0'))
          await bookTaskCharge(c, task, booked, { release: true })
        }
      }
      if (task.kind === 'plan' || task.kind === 'interpret') {
        const owner = await c.query<{ user_id: string }>(
          'SELECT user_id::text AS user_id FROM studio_projects WHERE id = $1',
          [task.projectId],
        )
        await bookDirectorCharge(
          deps.pool,
          task,
          c,
          owner.rows[0] ? BigInt(owner.rows[0].user_id) : null,
        )
      }
      await finishStudioTask(c, task, { status: 'canceled', error: 'project is no longer active' })
    })
    return false
  }
  if (
    p.status === 'paused' ||
    (p.status === 'awaiting_user' && p.reason === 'provider_failure' && task.kind !== 'interpret')
  ) {
    // Waiting out a pause is not an attempt: give the claim back so MAX_TASK_CLAIMS counts runs only.
    await withLease(deps.pool, task, async (c) => {
      await retryStudioTask(c, task, { delaySeconds: 60, error: 'project paused' })
      await c.query('UPDATE studio_tasks SET attempts = GREATEST(0, attempts - 1) WHERE id = $1', [
        task.id,
      ])
    })
    return false
  }
  return true
}

/** The provider has already accepted this execution; poll its idempotent result without a new take. */
async function waitForOriginal(deps: ExecuteDeps, task: StudioTask): Promise<void> {
  await withLease(deps.pool, task, async (c) => {
    await retryStudioTask(c, task, { delaySeconds: 30, error: 'IMAGE_REQUEST_IN_PROGRESS' })
    await c.query('UPDATE studio_tasks SET attempts = GREATEST(0, attempts - 1) WHERE id = $1', [
      task.id,
    ])
  })
}

/**
 * An executor error that is not a lost lease: retry with backoff a bounded number of times, then
 * close the task — a generation books what was charged and releases its reservation, a plan hands
 * the project to the user. Never leaves the task leased (it would re-run on every lease expiry).
 */
async function recover(deps: ExecuteDeps, task: StudioTask, err: unknown): Promise<void> {
  const e =
    err instanceof MediaProviderError
      ? err
      : task.kind === 'workflow_node'
        ? new MediaProviderError(
            typeof (err as { code?: unknown })?.code === 'string'
              ? String((err as { code: string }).code)
              : 'WORKFLOW_NODE_FAILED',
            false,
            (err as Error)?.message ?? 'error',
          )
        : new MediaProviderError('EXECUTOR_ERROR', true, (err as Error)?.message ?? 'error')
  if (task.kind === 'gen' && waitsForProvider(e.code)) {
    await waitForOriginal(deps, task)
    return
  }
  const canRetry =
    task.kind === 'workflow_node'
      ? e.retryable && task.attempts < MAX_PROVIDER_ATTEMPTS
      : !pausesProvider(e.code) && e.retryable && task.attempts < MAX_PROVIDER_ATTEMPTS
  if (canRetry) {
    await withLease(deps.pool, task, async (c) => {
      await retryStudioTask(c, task, {
        delaySeconds: 30 * 2 ** (task.attempts - 1),
        error: `${e.code}: ${e.message}`,
      })
      if (task.kind === 'workflow_node') {
        const nodeId = (task.payload as { nodeId?: unknown }).nodeId
        if (typeof nodeId === 'string') {
          await c.query(
            `UPDATE studio_workflow_nodes SET status = 'queued', progress_label = '服务繁忙，自动重试中...', updated_at = NOW()
              WHERE id = $1 AND project_id = $2 AND status IN ('queued','running')`,
            [nodeId, task.projectId],
          )
        }
      }
    })
    return
  }
  if (task.kind === 'workflow_node') {
    await failWorkflowNodeTask(deps, task, e)
    return
  }
  if (task.kind === 'compose') {
    await failCompose(deps, task, e.code, e.message)
    return
  }
  if (task.kind === 'qa') {
    await failQa(deps, task, e)
    return
  }
  if (task.kind === 'interpret') {
    await failInterpret(deps, task, e)
    return
  }
  if (task.kind === 'gen') {
    let g: GenPayload | null = null
    try {
      g = genPayload(task)
    } catch {
      g = null
    }
    if (g) {
      const p = await projectOf(deps.pool, task.projectId)
      const provider = deps.providers.get(g.providerId)
      await failGen(deps, task, g, e, p ? BigInt(p.user_id) : undefined, provider)
      return
    }
    await withLease(deps.pool, task, async (c) => {
      await bookTaskCharge(c, task, 0n, { release: true })
      await finishStudioTask(c, task, { status: 'failed', error: `${e.code}: ${e.message}` })
    })
    return
  }
  await withLease(deps.pool, task, async (c) => {
    await finishStudioTask(c, task, { status: 'failed', error: `${e.code}: ${e.message}` })
    if (task.kind === 'plan') {
      await c.query(
        `UPDATE studio_projects SET status = 'draft', settings = settings || '{"planFailed":true}'::jsonb,
                rev = rev + 1, updated_at = NOW() WHERE id = $1 AND status = 'planning'`,
        [task.projectId],
      )
      await appendStudioEvent(c, task.projectId, 'plan.failed', {
        message: '导演 agent 这次没能写出分镜方案，可以改一下需求或稍后再开拍。',
      })
      const owner = await c.query<{ user_id: string }>(
        'SELECT user_id::text AS user_id FROM studio_projects WHERE id = $1',
        [task.projectId],
      )
      await bookDirectorCharge(
        deps.pool,
        task,
        c,
        owner.rows[0] ? BigInt(owner.rows[0].user_id) : null,
      )
    }
  })
}

export async function executeTask(
  deps: ExecuteDeps,
  task: StudioTask,
  signal: AbortSignal,
): Promise<void> {
  try {
    if (task.attempts > MAX_TASK_CLAIMS) {
      throw new MediaProviderError('TOO_MANY_ATTEMPTS', false, `claimed ${task.attempts} times`)
    }
    if (!(await gate(deps, task))) return
    if (task.kind === 'creative') return await runCreative(deps, task, signal)
    if (task.kind === 'plan') return await runPlan(deps, task, signal)
    if (task.kind === 'gen') return await runGen(deps, task, signal)
    if (task.kind === 'compose') return await runCompose(deps, task, signal)
    if (task.kind === 'qa') return await runQa(deps, task)
    if (task.kind === 'interpret') return await runInterpret(deps, task, signal)
    if (task.kind === 'workflow_node') return await executeWorkflowNodeTask(deps, task, signal)
    throw new MediaProviderError('INVALID_TASK', false, `unknown task kind ${task.kind}`)
  } catch (err) {
    // A lost lease (or a timeout abort) belongs to the next holder; it must not write anything.
    if (err instanceof LeaseLostError || signal.aborted) throw err
    if (task.kind === 'creative') return await failCreative(deps, task)
    await recover(deps, task, err)
  }
}
