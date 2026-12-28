/**
 * Unified Large Payload Offload Gate (OCV5-840).
 *
 * Prevents oversized attachments, web extractions, delegate returns, and
 * swarm board payloads from flooding in-session context. Oversized payloads
 * are written atomically to `<workspaceDir>/.openclaude-artifacts/` (0600)
 * and replaced with a compact head+tail preview + file path handle for
 * on-demand `Read`/`Grep`.
 */
import { lstatSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import {
  type OffloadPayloadOptions,
  type OffloadPayloadResult,
  planPayload,
} from './contracts/payloadPreview.js'
import { artifactDestination } from './engine/payloadSpool.js'
import { contextPayloadOffloadsTotal } from './metrics.js'

export { safeSliceHead, safeSliceTail, truncateUtf8Safe } from './contracts/previewSlice.js'
export {
  SESSION_ARTIFACTS_DIR_NAME,
  sessionArtifactScopeId,
  cleanupSessionArtifacts,
} from './engine/sessionArtifacts.js'
export type { OffloadPayloadOptions, OffloadPayloadResult } from './contracts/payloadPreview.js'

function writePayloadArtifact(
  opts: OffloadPayloadOptions,
  payload: Extract<ReturnType<typeof planPayload>, { offloaded: true }>,
): string {
  const destination = artifactDestination(opts, payload)
  for (const dir of destination.dirs) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    destination.verify(dir, lstatSync(dir), realpathSync(dir))
  }
  const { file, tmp, prefix } = destination.paths()
  writeFileSync(tmp, payload.content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  if (!realpathSync(tmp).startsWith(prefix)) {
    rmSync(tmp, { force: true })
    throw new Error('ARTIFACT_TMP_ESCAPE')
  }
  renameSync(tmp, file)
  return file
}

export function offloadPayloadIfOversized(opts: OffloadPayloadOptions): OffloadPayloadResult {
  const plan = planPayload(opts)
  if (!plan.offloaded) return plan
  let artifactPath: string | undefined
  if (opts.workspaceDir) {
    try {
      artifactPath = writePayloadArtifact(opts, plan)
    } catch {
      artifactPath = undefined
    }
  }
  contextPayloadOffloadsTotal.inc({ category: plan.category })
  return plan.preview(artifactPath)
}
