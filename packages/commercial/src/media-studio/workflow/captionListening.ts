import { readFile } from 'node:fs/promises'
import { STUDIO_CODEX_DIRECTOR } from '../../grok/visionProxy.js'
import { audioDurationMs } from '../music/audioLength.js'
import type { Cue } from '../orchestrator/creativeContract.js'
import type { Source } from '../orchestrator/creativeRunner.js'
import { reserveDirectorStep } from '../orchestrator/directorBudget.js'
import { directorModelOf } from '../orchestrator/directorModel.js'
import type { ExecuteDeps } from '../orchestrator/executeHelpers.js'
import { LeaseLostError, withLease } from '../orchestrator/lease.js'
import { workflowQaCharge } from '../providers/charges.js'
import { MediaProviderError } from '../providers/types.js'
import type { StudioTask } from '../queue.js'
import { buildCaptionProofPrompt, parseCaptionProof } from './codexCaptionProof.js'
import { prepareStudioSpeech } from './studioSpeech.js'

/** Only pass media obtained from a tenant-checked blob. A video is never an MP3. */
export async function captionSource(
  file: { path: string; mime: string; bytes: number }, deps: Pick<ExecuteDeps, 'compose'>,
  signal: AbortSignal,
): Promise<Source> {
  const prepared = await prepareStudioSpeech(file, deps.compose, signal)
  signal.throwIfAborted()
  if (prepared) return prepared
  // Keep existing long recordings usable by STT even if a full Codex copy won't fit.
  if (['audio/mpeg', 'audio/wav'].includes(file.mime) && file.bytes <= 25 * 1024 * 1024) {
    const bytes = await readFile(file.path, { signal })
    const durationMs = audioDurationMs(file.mime, bytes)
    if (durationMs && (bytes.length > 6 * 1024 * 1024 || durationMs > 1_200_000)) {
      return { bytes, mime: file.mime, durationMs }
    }
  }
  throw new MediaProviderError('INVALID_INPUT', false, '无法提取完整音轨，请检查文件是否有声音轨道，或分段后重试')
}

type CaptionProof = {
  status: 'checked' | 'unavailable' | 'skipped'
  reason?: string
  model?: string
  listening?: string
  highlights?: Array<{ index: number; note: string }>
  changed?: number
  originals?: Array<{ index: number; text: string }>
}
type ProofResult = { cues: Cue[]; captionProof: CaptionProof; costCredits: bigint }

// A persisted marker must precede dispatch. A reclaimed worker must not repeat a
// possibly successful recognition request even when the ledger hasn't caught up.
async function claimProof(deps: ExecuteDeps, task: StudioTask, uid: string, signal: AbortSignal) {
  if (task.payload.captionProofStarted || task.reservedCredits !== 0n || !deps.qa?.maxCost) return false
  const marker = { captionProofStarted: true, providerId: workflowQaCharge.providerId }
  const reserve = await withLease(deps.pool, task, async (c) => {
    signal.throwIfAborted()
    const current = await c.query<{ settings: Record<string, unknown> }>(
      `SELECT p.settings FROM studio_projects p JOIN studio_tasks t ON p.id=t.project_id
        WHERE p.id=$1 AND p.user_id=$2 AND t.id=$3 AND p.deleted_at IS NULL
          AND p.status NOT IN ('failed','canceled') AND t.reserved_credits=0
          AND (t.payload->>'captionProofStarted') IS NULL FOR UPDATE OF p`,
      [task.projectId, uid, task.id],
    )
    const project = current.rows[0]
    if (!project || directorModelOf(project.settings) !== STUDIO_CODEX_DIRECTOR) return null
    const result = await reserveDirectorStep(c, deps.qa, task.projectId)
    if (typeof result === 'string') return null
    await c.query(
      'UPDATE studio_tasks SET reserved_credits=$2, payload=payload || $3::jsonb WHERE id=$1',
      [task.id, result.est.toString(), JSON.stringify(marker)],
    )
    return result.est
  })
  if (reserve === null) return false
  task.reservedCredits = reserve
  task.payload = { ...task.payload, ...marker }
  return true
}

export async function proofStudioCaptions(
  deps: ExecuteDeps, task: StudioTask, uid: string, source: Source, cues: Cue[], signal: AbortSignal,
): Promise<ProofResult> {
  signal.throwIfAborted()
  const skip = (reason: string): ProofResult =>
    ({ cues, captionProof: { status: 'skipped', reason }, costCredits: 0n })
  const caps = deps.creative?.allowed(uid) && deps.creative.capabilities(uid)
  if (!deps.grok || uid !== '3' || !caps || !caps.engine || caps.audioOnly ||
    (task.kind !== 'workflow_node' && task.kind !== 'creative')) return skip('not_available')
  const { bytes, mime, durationMs } = source
  if (!bytes?.length || (mime !== 'audio/wav' && mime !== 'audio/mpeg') ||
    bytes.length > 6 * 1024 * 1024 || !durationMs || durationMs > 1_200_000 ||
    Math.abs((audioDurationMs(mime, bytes) ?? -1_000) - durationMs) > (mime === 'audio/mpeg' ? 500 : 0)) return skip('outside_audio_limits')
  const prompt = buildCaptionProofPrompt(cues)
  if (!prompt || cues.some(c => c.endSec > durationMs / 1000 + 0.01)) return skip('invalid_timeline')
  if (!await claimProof(deps, task, uid, signal)) return skip('not_selected_or_already_attempted')

  let result: ReturnType<typeof parseCaptionProof> = null
  try {
    signal.throwIfAborted()
    const response = await deps.grok({
      userId: BigInt(uid), containerId: null, requestId: task.execRequestId,
      model: STUDIO_CODEX_DIRECTOR, billTo: 'user', prompt,
      media: { audio: { mediaType: mime, data: bytes.toString('base64') } },
      signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
    })
    if (response.model === STUDIO_CODEX_DIRECTOR) result = parseCaptionProof(response.text, cues)
  } catch (err) {
    if (err instanceof LeaseLostError) throw err
    // Missing/invalid proof must not discard an otherwise good timed transcript.
  }
  signal.throwIfAborted()
  // The same request id is also reconciled by the normal director charge sweep.
  const costCredits = await workflowQaCharge.read(deps.pool, BigInt(uid), task.execRequestId).catch(() => 0n)
  signal.throwIfAborted()
  if (!result) return { cues, captionProof: { status: 'unavailable', reason: 'not_verified' }, costCredits }
  const { cues: corrected, ...notes } = result
  const originals = cues.flatMap((cue, index) =>
    cue.text !== corrected[index]?.text ? [{ index, text: cue.text }] : [])
  return {
    cues: corrected,
    captionProof: { status: 'checked', model: STUDIO_CODEX_DIRECTOR, ...notes, originals },
    costCredits,
  }
}
