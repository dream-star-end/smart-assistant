import { getBalanceBreakdown, spendTwoBucket } from '../../billing/spend.js'
import { musicCommit } from '../../flow/music.js'
import { getOrgSpendableForUser, resolveOrgBillingContext } from '../../org/orgBilling.js'
import { speechParts } from './speech.js'
import { reserveAudio } from './googleAudio.js'
import { randomUUID } from 'node:crypto'
import { captionSource, proofStudioCaptions } from '../workflow/captionListening.js'
import type { Pool, PoolClient } from 'pg'
import { HttpError } from '../../http/util.js'
import { addStudioBlobRef } from '../blobs.js'
import { type StudioTask, enqueueStudioTask, finishStudioTask } from '../queue.js'
import { appendStudioEvent } from '../store.js'
import type { AdvanceDeps } from './advance.js'
import { bookTaskCharge, reserveBudget } from './budget.js'
import {
  type CreativeInputs,
  type CreativeJob,
  type CreativePlan,
  type Cue,
  creativePlan,
  providerFor,
  creativeRequest,
  creativeInputHint,
  googleJob,
  isSoundJob,
  jobTitle,
  placeRequest,
} from './creativeContract.js'
import type { CreativeRunner, Source } from './creativeRunner.js'
import { MAX_INFLIGHT_PER_PROJECT } from './decide.js'
import type { ExecuteDeps } from './execute.js'
import { parseStudioFlow, queueStudioFlow } from './flowStudio.js'
import { withLease } from './lease.js'
import { selectProjectMedia } from './mediaSelection.js'

export const CREATIVE_CREDIT_PRICES = {
  voice: 10n,
  dialogue: 10n,
  edge: 0n,
  sfx: 10n,
  music: 20n,
  upscale: 20n,
  ambient: 0n,
  captions: 0n,
} as const satisfies Record<CreativeJob['kind'], bigint>

export function creativeJobCreditPrice(job: CreativeJob): bigint {
  return CREATIVE_CREDIT_PRICES[job.kind]
}

export async function ensureCreativeSpendableBalance(
  c: PoolClient,
  uid: string,
  price: bigint,
): Promise<void> {
  if (price <= 0n) return
  const orgCtx = await resolveOrgBillingContext(c, BigInt(uid))
  const lockKey = orgCtx?.billingEnabled ? `org:${orgCtx.orgId}` : `user:${uid}`
  await c.query("SELECT pg_advisory_xact_lock(hashtext('studio.creative-billing:' || $1))", [
    lockKey,
  ])
  const personal = (await getBalanceBreakdown(uid, c)).total
  const ownInflight = await c.query<{ reserved: string }>(
    `SELECT COALESCE(SUM(t.reserved_credits), 0)::text AS reserved
       FROM studio_tasks t
       JOIN studio_projects p ON p.id = t.project_id
      WHERE p.user_id = $1
        AND t.status IN ('queued', 'leased')
        AND t.reserved_credits > 0`,
    [uid],
  )
  const ownReserved = BigInt(ownInflight.rows[0]?.reserved ?? '0')
  let orgAfterOthers = 0n
  if (orgCtx?.billingEnabled) {
    const org = await getOrgSpendableForUser(uid, c)
    const otherOrgInflight = await c.query<{ reserved: string }>(
      `SELECT COALESCE(SUM(t.reserved_credits), 0)::text AS reserved
         FROM studio_tasks t
         JOIN studio_projects p ON p.id = t.project_id
         JOIN org_memberships m
           ON m.user_id = p.user_id
          AND m.org_id = $1::bigint
          AND m.status = 'active'
          AND m.billing_enabled = TRUE
        WHERE p.user_id <> $2::bigint
          AND t.status IN ('queued', 'leased')
          AND t.reserved_credits > 0`,
      [orgCtx.orgId, uid],
    )
    const otherOrgReserved = BigInt(otherOrgInflight.rows[0]?.reserved ?? '0')
    orgAfterOthers = org > otherOrgReserved ? org - otherOrgReserved : 0n
  }
  const total = personal + orgAfterOthers
  const available = total > ownReserved ? total - ownReserved : 0n
  if (available < price) {
    throw new HttpError(
      402,
      'ERR_INSUFFICIENT_CREDITS',
      `积分不足，当前可用 ${available} 积分，需要 ${price} 积分`,
    )
  }
}

export async function settleCreativeChargeInTx(
  c: PoolClient,
  input: {
    uid: string
    projectId: string
    takeId: string
    price: bigint
    jobKind: CreativeJob['kind']
    provider: string
  },
): Promise<bigint> {
  if (input.price <= 0n) return 0n
  const chargeRequestId = `creative:${input.takeId}`
  const priorCharge = await c.query<{ cost_credits: string }>(
    'SELECT cost_credits::text AS cost_credits FROM studio_charges WHERE user_id=$1 AND request_id=$2',
    [input.uid, chargeRequestId],
  )
  if (priorCharge.rows[0]) {
    return BigInt(priorCharge.rows[0].cost_credits)
  }
  const orgCtx = await resolveOrgBillingContext(c, BigInt(input.uid))
  const spend = await spendTwoBucket(c, {
    userId: input.uid,
    amount: input.price,
    reason: 'media_studio',
    ref: { type: 'studio_creative', id: String(input.takeId) },
    memo: `studio creative ${input.jobKind} provider=${input.provider}`,
    orgId: orgCtx?.billingEnabled ? orgCtx.orgId : undefined,
    monthlyOrgBudget: orgCtx?.billingEnabled ? orgCtx.monthlyOrgBudget : undefined,
  })
  const chargedCredits = spend.debited
  const recorded = await c.query<{ id: string }>(
    `INSERT INTO studio_charges(user_id, project_id, request_id, kind, cost_credits, ledger_id)
     VALUES ($1, $2, $3, 'music', $4, $5)
     ON CONFLICT (user_id, request_id) DO NOTHING
     RETURNING id::text AS id`,
    [
      input.uid,
      input.projectId,
      chargeRequestId,
      chargedCredits.toString(),
      spend.primaryLedgerId?.toString() ?? null,
    ],
  )
  if (recorded.rowCount !== 1) {
    throw new Error('CREATIVE_CHARGE_CONFLICT')
  }
  return chargedCredits
}

const invalid = () => new HttpError(400, 'STUDIO_TOOL_INPUT', 'invalid creative input')
const unavailable = () => new HttpError(503, 'STUDIO_TOOL_OFF', 'creative tool not configured')
const gone = () => new HttpError(404, 'STUDIO_FLOW_GONE', 'media not found')
const conflict = () => new HttpError(409, 'STUDIO_BAD_TRANSITION', 'project cannot take work now')
function requireRunner(runner: CreativeRunner | undefined, uid: string, job?: CreativeJob) {
  if (!runner?.allowed(uid)) throw unavailable()
  const cap = runner.capabilities(uid)
  if (job && isSoundJob(job)) {
    if (uid !== '3' || !cap.sound || (job.kind === 'voice' && !cap.sound.voice)) throw unavailable()
    return runner
  }
  if (job?.kind === 'music') {
    if (job.channel === 'flow-music') {
      if (!cap.subscriptionMusic || !cap.sharedAudio) throw unavailable()
      return runner
    }
    if (cap.subscriptionMusic !== undefined && job.channel !== 'api') throw unavailable()
    if (job.channel === 'api' && !cap.sharedAudio) throw unavailable()
  }
  if (job?.kind === 'edge' && cap.sharedEdge && cap.edge) return runner
  if (job?.kind === 'upscale' && cap.sharedUpscale && cap.upscale) return runner
  if (job?.kind === 'ambient' && cap.sharedAmbient) return runner
  if (job?.kind === 'sfx' && cap.sharedSfx && cap.sfx) return runner
  if (job && cap.sharedAudio && googleJob(job)) {
    const ready =
      job.kind === 'voice' && job.channel === 'openai'
        ? cap.openaiReady
        : job.kind === 'music'
          ? (cap.apiMusicReady ?? cap.audioReady)
          : cap.audioReady
    if (!ready) throw unavailable()
    return runner
  }
  if (job?.kind === 'voice' && (job.channel || job.prompt.length > 2000)) throw unavailable()
  if (job && cap.audioOnly) throw unavailable()
  if (
    job &&
    (job.kind === 'sfx'
      ? !cap.sfx
      : job.kind === 'edge'
        ? !cap.edge
        : job.kind === 'upscale'
          ? !cap.upscale
          : job.kind !== 'ambient' && !cap.engine)
  )
    throw unavailable()
  return runner
}
async function lock(c: PoolClient, uid: string, project: string, shotId?: string) {
  const p = await c.query<{ status: string; settings: Record<string, unknown> }>(
    'SELECT status,settings FROM studio_projects WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL FOR UPDATE',
    [project, uid],
  )
  if (!p.rows[0]) throw gone()
  if (
    shotId &&
    !(
      await c.query('SELECT 1 FROM studio_shots WHERE id=$1 AND project_id=$2 FOR UPDATE', [
        shotId,
        project,
      ])
    ).rowCount
  )
    throw gone()
  return p.rows[0]
}
// Source ids may be uploaded assets or finished takes. No user paths, URLs, shas or external ids.
async function lookup(db: PoolClient | Pool, project: string, uid: string, id?: string) {
  const rows = await db.query<{
    id: string
    sha: string
    mime: string
    bytes: number
    duration: number | null
    observed_ms: unknown
    job: string | null
    type: string
    label: string
    shot: string | null
  }>(
    `
 SELECT s.*, b.mime,b.bytes FROM (
  SELECT a.id::text AS id,a.blob_sha AS sha,NULL::integer AS duration, NULL::text AS job,'asset' AS type, a.name AS label,
    COALESCE(a.meta->'job'->>'shotId',a.meta->'flow'->>'targetShotId') AS shot,
    a.meta->'durationMs' AS observed_ms FROM studio_assets a
   WHERE a.project_id=$1 AND a.user_id=$2 AND a.kind<>'voice' AND ($3::uuid IS NULL OR a.id=$3)
  UNION ALL
  SELECT t.id::text,t.blob_sha,(t.meta->>'durationMs')::float8,
   CASE WHEN t.provider IN ('flow-video','flow-image') AND COALESCE(t.provider_ref,original.provider_ref)->>'table'='flow_media_jobs'
     THEN COALESCE(t.provider_ref,original.provider_ref)->>'id' END,t.owner_kind,
   COALESCE(a.name, '镜头 '||(s.ordinal+1)::text, l.text, t.owner_kind)||' v'||t.version::text,
   COALESCE(s.id::text,l.shot_id::text,a.meta->'flow'->>'targetShotId',a.meta->'job'->>'shotId'),
   t.meta->'durationMs'
   FROM studio_takes t JOIN studio_projects p ON p.id=t.project_id
   LEFT JOIN studio_assets a ON t.owner_kind='bible' AND a.project_id=p.id AND a.id=t.owner_id
   LEFT JOIN studio_lines l ON t.owner_kind='line' AND l.project_id=p.id AND l.id=t.owner_id
   LEFT JOIN studio_shots s ON t.owner_kind IN ('shot_video','shot_frame') AND s.project_id=p.id AND s.id=t.owner_id
   LEFT JOIN studio_takes original ON original.project_id=t.project_id AND original.owner_kind='bible'
    AND original.owner_id::text=t.meta->>'flowAssetId' AND original.provider IN ('flow-video','flow-image')
    AND original.blob_sha=t.blob_sha AND original.status='succeeded'
   WHERE t.project_id=$1 AND p.user_id=$2 AND t.status='succeeded' AND ($3::uuid IS NULL OR t.id=$3)
 ) s JOIN studio_blobs b ON b.sha256=s.sha
 WHERE EXISTS (SELECT 1 FROM studio_blob_refs WHERE user_id=$2 AND sha256=b.sha256)
 ORDER BY s.id LIMIT 600`,
    [project, uid, id ?? null],
  )
  return rows.rows
}
const audio = (r: { mime: string; bytes: number }) =>
  ['audio/mpeg', 'audio/wav'].includes(r.mime) && Number(r.bytes) <= 25 * 1024 * 1024
export async function creativeInputs(
  pool: Pool,
  runner: CreativeRunner,
  project: string,
  uid: string,
  shotId?: string | null,
): Promise<CreativeInputs> {
  await runner.prepareSound?.(uid)
  const cap = runner.capabilities(uid)
  const rows = (await lookup(pool, project, uid)).filter(
    (r) => !shotId || !r.shot || r.shot === shotId,
  )
  const timings: NonNullable<CreativeInputs['timings']> = {}
  for (const { id, mime, observed_ms: ms } of rows) {
    if (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms <= 0) continue
    const kind = mime.split('/')[0]
    if (kind === 'audio' || kind === 'video') timings[id] = { kind, durationMs: ms }
  }
  return {
    timings,
    labels: Object.fromEntries(rows.map((r) => [r.id, r.label.slice(0, 48)])),
    sfx: cap.sfx,
    ...(cap.sound ? { sound: cap.sound } : {}),
    audioOnly: cap.audioOnly,
    sharedAudio: cap.sharedAudio,
    audioReady: cap.audioReady,
    apiMusicReady: cap.apiMusicReady,
    openaiReady: cap.openaiReady,
    subscriptionMusic: cap.subscriptionMusic,
    sharedEdge: cap.sharedEdge ?? cap.edge,
    sharedAmbient: cap.sharedAmbient,
    sharedSfx: cap.sharedSfx,
    audio: cap.audioOnly
      ? []
      : rows
          .filter((r) => r.type !== 'bible' && audio(r))
          .map((r) => r.id)
          .slice(0, 32),
    video: !cap.upscale
      ? []
      : rows
          .filter((r) => r.job && (r.mime.startsWith('video/') || r.mime.startsWith('image/')))
          .map((r) => r.id)
          .slice(0, 32),
    images: rows
      .filter(
        (r) =>
          ['asset', 'shot_frame'].includes(r.type) &&
          ['image/jpeg', 'image/png', 'image/webp'].includes(r.mime),
      )
      .map((r) => r.id)
      .slice(0, 32),
  }
}
async function sourceFor(db: PoolClient | Pool, project: string, uid: string, j: CreativeJob) {
  if (j.kind !== 'captions' && j.kind !== 'upscale') return null
  const [r] = await lookup(db, project, uid, j.sourceId)
  if (
    !r ||
    (j.kind === 'captions'
      ? !audio(r) && !['video/mp4', 'video/webm'].includes(r.mime)
      : !r.job || (!r.mime.startsWith('video/') && !r.mime.startsWith('image/')))
  )
    throw gone()
  return r
}

export async function queueCreative(
  c: PoolClient,
  deps: AdvanceDeps | undefined,
  uid: string,
  project: string,
  body: unknown,
) {
  const parsed = creativeRequest.safeParse(body)
  if (!parsed.success) throw new HttpError(400, 'STUDIO_TOOL_INPUT', creativeInputHint(body, parsed.error.issues[0]))
  const { job, requestId } = parsed.data
  const runner = requireRunner(deps?.creative, uid, job)
  const p = await lock(c, uid, project, job.shotId)
  const prev = await c.query<{ id: string; same: boolean }>(
    `SELECT id::text,meta->'job'=$4::jsonb AS same FROM studio_assets WHERE project_id=$1 AND user_id=$2 AND meta->>'source'='director_tools' AND meta->>'requestId'=$3`,
    [project, uid, requestId, JSON.stringify(job)],
  )
  if (prev.rows[0]) {
    if (!prev.rows[0].same) throw new HttpError(409, 'STUDIO_FLOW_CONFLICT', 'request already used')
    return { assetId: prev.rows[0].id }
  }
  if (
    !['draft', 'running', 'awaiting_user', 'planning', 'done'].includes(p.status) ||
    p.settings.awaitingReason === 'provider_failure'
  )
    throw conflict()
  const active = await c.query(
    `SELECT 1 FROM studio_tasks WHERE project_id=$1 AND status IN ('queued','leased') AND kind IN ('gen','creative','qa') LIMIT $2`,
    [project, MAX_INFLIGHT_PER_PROJECT],
  )
  if ((active.rowCount ?? 0) >= MAX_INFLIGHT_PER_PROJECT)
    throw new HttpError(409, 'STUDIO_FLOW_LIMIT', 'project queue full')
  const cap = runner.capabilities(uid)
  const sharedAudio =
    (googleJob(job) && cap.sharedAudio === true) || (job.kind === 'edge' && cap.sharedEdge === true)
  if (sharedAudio !== (parsed.data.sharedAudio === true)) throw unavailable()
  await sourceFor(c, project, uid, job)
  const billingEnabled = deps?.creativeBilling !== false
  const price = billingEnabled ? creativeJobCreditPrice(job) : 0n
  if (price > 0n) {
    await ensureCreativeSpendableBalance(c, uid, price)
  }
  if (sharedAudio)
    await reserveAudio(c, uid, job.kind === 'voice' ? speechParts(job.prompt).length : 1)
  if (price > 0n) {
    const ok = await reserveBudget(c, project, price)
    if (!ok) {
      throw new HttpError(409, 'STUDIO_BUDGET_EXCEEDED', '项目剩余积分预算不足，请调高预算后再试')
    }
  }
  const assetId = randomUUID()
  const takeId = randomUUID()
  const meta = { source: 'director_tools', requestId, job }
  await c.query(
    `INSERT INTO studio_assets(id,project_id,user_id,kind,name,meta) VALUES ($1,$2,$3,'reference',$4,$5::jsonb)`,
    [assetId, project, uid, jobTitle(job), JSON.stringify(meta)],
  )
  await c.query(
    `INSERT INTO studio_takes(id,project_id,owner_kind,owner_id,version,provider,model,op,status)
   VALUES ($1,$2,'bible',$3,1,'studio-creative',$4,$5,'queued')`,
    [takeId, project, assetId, providerFor(job), `creative.${job.kind}`],
  )
  await enqueueStudioTask(c, {
    projectId: project,
    kind: 'creative',
    payload: {
      assetId,
      takeId,
      booked: '0',
      ...(price > 0n ? { priceCredits: price.toString() } : {}),
      ...(sharedAudio ? { sharedAudio: true } : {}),
    },
    idempotencyKey: `creative:${takeId}`,
    reservedCredits: price,
  })
  await appendStudioEvent(c, project, 'take.queued', {
    ownerId: assetId,
    takeId,
    message: `${providerFor(job)} 已排队：${jobTitle(job)}`,
  })
  return { assetId }
}

// A reclaimed task must never resend a third-party request whose outcome is unknown.
export async function runCreative(deps: ExecuteDeps, task: StudioTask, signal: AbortSignal) {
  const { assetId, takeId } = task.payload
  const project = task.projectId
  const row = await withLease(deps.pool, task, async (c) => {
    const q = await c.query<{ uid: string; job: CreativeJob }>(
      `UPDATE studio_takes t SET status='running' FROM studio_assets a
    JOIN studio_projects p ON a.project_id=p.id AND a.user_id=p.user_id
    WHERE a.id=$1 AND a.project_id=$2 AND t.id=$3 AND t.project_id=a.project_id AND t.owner_id=a.id
      AND t.provider='studio-creative' AND t.status='queued' AND a.meta->>'source'='director_tools'
      AND p.deleted_at IS NULL AND p.status NOT IN ('failed','canceled')
    RETURNING a.user_id::text AS uid,a.meta->'job' AS job`,
      [assetId, project, takeId],
    )
    return q.rows[0]
  })
  if (!row) throw new Error('CREATIVE_INTERRUPTED')
  const { uid, job } = row
  if (isSoundJob(job)) await deps.creative?.prepareSound?.(uid)
  const runner = requireRunner(deps.creative, uid, job)
  const source: Source = isSoundJob(job) ? { soundRequestId: task.id } : {}
  const src = await sourceFor(deps.pool, project, uid, job)
  if (src && job.kind === 'captions') {
    const f = await deps.blobs.open(BigInt(uid), src.sha)
    if (!f) throw gone()
    Object.assign(source, await captionSource(f, deps, signal))
  } else if (src?.job) {
    source.flowJob = src.job
    source.durationMs = src.duration ?? undefined
  }
  signal.throwIfAborted()
  const out = await runner.run(uid, job, source, signal, task.payload.sharedAudio === true)
  signal.throwIfAborted()
  const blob = out.bytes
    ? await deps.blobs.put({
        userId: BigInt(uid),
        mime: out.mime,
        source: out.bytes,
        maxBytes: out.bytes.length,
        ref: { kind: 'take', id: String(takeId) },
      })
    : null
  if (!blob && !out.cues?.length) throw invalid()
  const checked = job.kind === 'captions' && out.cues?.length
    ? await proofStudioCaptions(deps, task, uid, source, out.cues, signal)
    : undefined
  const billingEnabled = deps.creativeBilling !== false
  const price = billingEnabled ? creativeJobCreditPrice(job) : 0n
  await withLease(deps.pool, task, async (c) => {
    signal.throwIfAborted()
    const current = await c.query(
      `SELECT 1 FROM studio_projects WHERE id=$1 AND user_id=$2 AND status NOT IN ('failed','canceled') AND deleted_at IS NULL FOR UPDATE`,
      [project, uid],
    )
    if (!current.rowCount) throw gone()
    const info = JSON.stringify({
      mime: out.mime, durationMs: out.durationMs, cues: checked?.cues ?? out.cues,
      ...(job.kind === 'captions' && src ? { sourceBlobSha: src.sha } : {}),
      ...(checked ? { captionProof: checked.captionProof } : {}),
    })
    const updatedTake = await c.query<{ id: string }>(
      `UPDATE studio_takes SET status='succeeded',blob_sha=$2,cost_credits=$3,meta=meta||$4::jsonb,finished_at=NOW()
        WHERE id=$1 AND project_id=$5 AND status='running'
        RETURNING id::text AS id`,
      [takeId, blob?.sha ?? null, (checked?.costCredits ?? price).toString(), info, project],
    )
    if (updatedTake.rowCount !== 1) {
      if (task.reservedCredits > 0n) {
        const booked = BigInt(String((task.payload as { booked?: unknown }).booked ?? '0'))
        await bookTaskCharge(c, task, booked, { release: true })
      }
      await finishStudioTask(c, task, { status: 'done' })
      return
    }
    await c.query(
      'UPDATE studio_assets SET blob_sha=$2,meta=meta||$3::jsonb WHERE id=$1 AND project_id=$4',
      [assetId, blob?.sha ?? null, info, project],
    )
    let chargedCredits = checked?.costCredits ?? 0n
    if (price > 0n) {
      chargedCredits = await settleCreativeChargeInTx(c, {
        uid,
        projectId: project,
        takeId: String(takeId),
        price,
        jobKind: job.kind,
        provider: providerFor(job),
      })
      if (chargedCredits !== price) {
        await c.query('UPDATE studio_takes SET cost_credits=$2 WHERE id=$1 AND project_id=$3', [
          takeId,
          chargedCredits.toString(),
          project,
        ])
      }
    }
    if (task.reservedCredits > 0n || chargedCredits > 0n) {
      await bookTaskCharge(c, task, chargedCredits, { release: true })
    }
    await appendStudioEvent(c, project, 'take.succeeded', {
      ownerId: assetId,
      takeId,
      costCredits: chargedCredits.toString(),
      message: `${providerFor(job)} 已生成，可在「创作」中预览和采用。`,
    })
    await finishStudioTask(c, task, { status: 'done' })
  })
  const commit=out.bytes && musicCommit(out.bytes)
  if(commit && blob){
    const saved=await deps.blobs.open(BigInt(uid),blob.sha).catch(()=>null)
    if(saved)await commit(saved.path,saved.sha)
  }
}

export async function failCreative(deps: ExecuteDeps, task: StudioTask) {
  await withLease(deps.pool, task, async (c) => {
    await c.query(
      `UPDATE studio_takes SET status='failed',error_code='CREATIVE_FAILED',finished_at=NOW() WHERE id=$1 AND project_id=$2 AND status IN ('queued','running')`,
      [task.payload.takeId, task.projectId],
    )
    if (task.reservedCredits > 0n) {
      const booked = BigInt(String((task.payload as { booked?: unknown }).booked ?? '0'))
      await bookTaskCharge(c, task, booked, { release: true })
    }
    await appendStudioEvent(c, task.projectId, 'take.failed', {
      ownerId: task.payload.assetId,
      message: '创作未完成。未自动重发，请先核对外部服务用量。',
    })
    await finishStudioTask(c, task, { status: 'failed', error: 'CREATIVE_FAILED' })
  })
}

type FlowDraft = Extract<CreativePlan['jobs'][number], { kind: 'flow' }>
function requestFor(j: FlowDraft, maxCredits: number, frames = new Set<string>()) {
  return {
    requestId: randomUUID(),
    targetShotId: j.shotId,
    mode: j.mode,
    prompt: j.prompt,
    model: j.model,
    aspect: j.aspect,
    durationSec: j.durationSec,
    sources: j.sourceIds.map((id) => (frames.has(id) ? { takeId: id } : { assetId: id })),
    maxCredits,
  }
}
export function directorQuotes(deps: ExecuteDeps, uid: string, jobs: CreativePlan['jobs']) {
  return jobs.map((j) => {
    if (j.kind !== 'flow') {
      requireRunner(deps.creative, uid, j)
      return Number(creativeJobCreditPrice(j))
    }
    const { providerId } = parseStudioFlow(requestFor(j, 0))
    const op =
      j.mode === 't2i'
        ? 'image.generate'
        : j.mode === 'i2i'
          ? 'image.edit'
          : j.mode === 't2v'
            ? 'video.from_text'
            : 'video.from_image'
    const selected = selectProjectMedia(deps.providers, { id: uid }, op, undefined, {
      only: providerId,
      model: j.model,
    })
    if (!selected || selected.model !== j.model) throw unavailable()
    return Number(
      selected.provider.estimateMaxCost({ op, model: j.model, durationSec: j.durationSec }),
    )
  })
}
export async function queueDirectorPlan(
  c: PoolClient,
  deps: AdvanceDeps,
  uid: string,
  project: string,
  id: string,
  args: unknown,
  quotes: unknown,
  sharedAudio = false,
) {
  const { jobs } = creativePlan.parse(args)
  if (!Array.isArray(quotes) || quotes.length !== jobs.length) throw invalid()
  requireRunner(deps.creative, uid)
  const refs = jobs.flatMap((j) => (j.kind === 'flow' ? j.sourceIds : []))
  const frames = new Set<string>()
  if (refs.length) {
    const rows = await c.query<{ id: string }>(
      "SELECT id::text FROM studio_takes WHERE project_id=$1 AND owner_kind='shot_frame' AND status='succeeded' AND id=ANY($2::uuid[])",
      [project, refs],
    )
    for (const row of rows.rows) frames.add(row.id)
  }
  const assets = []
  for (const [i, j] of jobs.entries()) {
    const r =
      j.kind === 'flow'
        ? await queueStudioFlow(c, deps, uid, project, requestFor(j, quotes[i], frames))
        : await queueCreative(c, deps, uid, project, {
            requestId: randomUUID(),
            confirmed: true,
            ...(sharedAudio &&
            (googleJob(j) || (j.kind === 'edge' && deps.creative?.capabilities(uid).sharedEdge))
              ? { sharedAudio: true }
              : {}),
            job: j,
          })
    assets.push(r.assetId)
  }
  await c.query(
    `UPDATE studio_annotations SET status='applied',interpretation=interpretation||jsonb_build_object('execution',jsonb_build_object('state','done','assets',$2::jsonb)) WHERE id=$1`,
    [id, JSON.stringify(assets)],
  )
  await appendStudioEvent(c, project, 'annotation.applied', {
    annotationId: id,
    message: `导演已提交 ${assets.length} 项创作，生成结果将保留为候选素材。`,
  })
}

export interface Placement {
  assetId: string
  shotId: string
  kind: CreativeJob['kind']
  gainDb: number
  offsetSec: number
}
export interface Layer extends Placement {
  sha: string | null
  mime: string
  durationMs: number
  cues?: Cue[]
  text?: string
}
export async function loadLayers(
  db: Pool | PoolClient,
  project: string,
  uid: string,
  raw: unknown,
): Promise<Layer[]> {
  if (!Array.isArray(raw) || !raw.length) return []
  const placements = raw as Placement[]
  const r = await db.query<{
    id: string
    sha: string | null
    meta: { job: CreativeJob; mime: string; durationMs: number; cues?: Cue[] }
  }>(
    `SELECT id::text,blob_sha AS sha,meta FROM studio_assets
 WHERE project_id=$1 AND user_id=$2 AND id=ANY($3::uuid[]) AND meta->>'source'='director_tools'`,
    [project, uid, placements.map((l) => l.assetId)],
  )
  return placements.map((l) => {
    const row = r.rows.find((a) => a.id === l.assetId)
    if (!row || row.meta.job.kind !== l.kind || (!row.sha && !row.meta.cues)) throw gone()
    const { mime, durationMs, cues, job } = row.meta
    return {
      ...l,
      sha: row.sha,
      mime,
      durationMs,
      cues,
      text: 'voice' in job ? job.prompt : undefined,
    }
  })
}
export async function placeCreative(
  c: PoolClient,
  deps: AdvanceDeps | undefined,
  uid: string,
  project: string,
  body: unknown,
) {
  requireRunner(deps?.creative, uid)
  const input = placeRequest.safeParse(body)
  if (!input.success) throw invalid()
  const { assetId, shotId, offsetSec, gainDb, remove } = input.data
  const p = await lock(c, uid, project, shotId)
  if (!['draft', 'running', 'awaiting_user', 'done', 'paused'].includes(p.status)) throw conflict()
  const result = await c.query<{
    job: CreativeJob
    sha: string | null
    meta: { durationMs: number; mime?: string }
    name: string
  }>(
    `
 SELECT a.meta->'job' AS job,a.blob_sha AS sha,a.meta,a.name FROM studio_assets a JOIN studio_takes t
   ON t.project_id=a.project_id AND t.owner_id=a.id AND t.owner_kind='bible' AND t.provider='studio-creative'
 WHERE a.id=$1 AND a.project_id=$2 AND a.user_id=$3 AND a.meta->>'source'='director_tools' AND t.status='succeeded'`,
    [assetId, project, uid],
  )
  const a = result.rows[0]
  if (!a) throw gone()
  const kind = a.job.kind
  const settings = { ...p.settings }
  if (kind === 'music' || kind === 'upscale') {
    const video = kind === 'upscale'
    if (
      (video && (!shotId || (typeof a.meta?.mime === 'string' && a.meta.mime.startsWith('image/')))) ||
      !a.sha ||
      remove
    )
      throw invalid()
    const owner = video ? shotId! : project
    const ownerKind = video ? 'shot_video' : 'music'
    const prior = await c.query<{ id: string }>(
      `SELECT id::text FROM studio_takes WHERE project_id=$1 AND owner_kind=$2 AND owner_id=$3 AND meta->>'creativeAssetId'=$4 AND blob_sha IS NOT NULL`,
      [project, ownerKind, owner, assetId],
    )
    const takeId = prior.rows[0]?.id ?? randomUUID()
    if (!prior.rows[0]) {
      if (!(await addStudioBlobRef(c, BigInt(uid), a.sha, { kind: 'take', id: takeId })))
        throw gone()
      await c.query(
        `INSERT INTO studio_takes(id,project_id,owner_kind,owner_id,version,provider,model,op,status,blob_sha,meta,finished_at)
     VALUES($1,$2,$3,$4,(SELECT COALESCE(MAX(version),0)+1 FROM studio_takes WHERE owner_kind=$3 AND owner_id=$4),
     'studio-creative',$5,$6,'succeeded',$7,$8::jsonb,NOW())`,
        [
          takeId,
          project,
          ownerKind,
          owner,
          providerFor(a.job),
          video ? 'video.upscale' : 'music.generate',
          a.sha,
          JSON.stringify({
            creativeAssetId: assetId,
            durationMs: a.meta.durationMs,
            ...(video ? {} : { track: { title: a.name, durationMs: a.meta.durationMs } }),
          }),
        ],
      )
    }
    if (video)
      await c.query(
        `UPDATE studio_shots SET active_take_id=$2,status='ready',spec=spec-'frameTakeId' WHERE id=$1 AND project_id=$3`,
        [shotId, takeId, project],
      )
    else if (settings.musicTakeId !== takeId) {
      settings.musicTakeId = takeId
      settings.musicEdit = undefined
    }
  } else {
    const layers = Array.isArray(settings.creativeLayers)
      ? (settings.creativeLayers as Placement[])
      : []
    const next = layers.filter((l) => l.assetId !== assetId)
    if (!remove) {
      if (!shotId || next.length >= 12) throw invalid()
      const slot = await c.query<{ available: number }>(
        `SELECT LEAST(COALESCE((s.spec->>'durationSec')::float8,5),COALESCE((v.meta->>'durationMs')::float8/1000,600)) AS available
    FROM studio_shots s LEFT JOIN studio_takes v ON v.id=s.active_take_id WHERE s.id=$1 AND s.project_id=$2`,
        [shotId, project],
      )
      if (!slot.rows[0] || offsetSec >= slot.rows[0].available) throw invalid()
      next.push({ assetId, shotId, kind, gainDb, offsetSec })
    }
    settings.creativeLayers = next
  }
  if (p.status === 'paused' && settings.resumeTo === 'done') settings.resumeTo = 'running'
  await c.query(
    `UPDATE studio_projects SET settings=$2::jsonb,status=CASE WHEN status='done' THEN 'running' ELSE status END,
             rev=rev+1,updated_at=NOW() WHERE id=$1`,
    [project, JSON.stringify(settings)],
  )
  await appendStudioEvent(c, project, 'take.selected', {
    assetId,
    shotId,
    message: (remove ? '已从时间轴移除：' : '已采用：') + a.name,
  })
  return { assetId }
}
