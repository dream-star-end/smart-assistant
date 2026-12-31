import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { paths } from '@openclaude/storage/paths'
import type { TurnSummary, TurnToolEntry } from '../engine/engineEvents.js'
import { takeDurableEventOrdinal } from './sessionUtils.js'
import type { TurnAttemptParams } from './turnState.js'

/** Only accept a final cut, never a general file mention, input shot or review copy.
 * Tool output is untrusted: it can nominate a digest, not a path or a success status. */
function finalDigest(tool: TurnToolEntry): string | undefined {
  if (tool.isError || tool.completed === false || !/^(?:Bash|mcp__openclaude[-_]memory__oc_bash|exec_command)$/.test(tool.toolName)) return
  const output = tool.output
  if (typeof output !== 'string') return
  const receipt = /^(?:studioFinalSha256=([a-f0-9]{64})\s*$|\{"studioFinalSha256":\s*"([a-f0-9]{64})",)/m.exec(output)
  if (receipt) return receipt[1] ?? receipt[2]
  // Older Studio wrappers printed the compose result and download in one command.
  const start = output.lastIndexOf('COMPOSE RESULT:')
  const end = output.lastIndexOf('Downloaded: ')
  if (start < 0 || end <= start) return
  try {
    const cut = JSON.parse(output.slice(start + 'COMPOSE RESULT:'.length, end))
    if (cut?.status !== 'succeeded' || cut.qa?.passed !== true || cut.qa?.hasVideo !== true ||
        typeof cut.blobSha !== 'string' || !/^[a-f0-9]{64}$/.test(cut.blobSha)) return
    const download = output.slice(end)
    if (download.includes('/studio-' + cut.blobSha.slice(0, 12) + '.mp4 ') &&
        download.includes('sha=' + cut.blobSha + ')')) return cut.blobSha
  } catch { /* not a complete compose receipt */ }
}

export async function verifiedStudioCut(
  tools: readonly TurnToolEntry[], startedAt: number, root = paths.generatedDir,
): Promise<string | undefined> {
  let digest: string | undefined
  for (let i = tools.length - 1; i >= 0 && !digest; i--) digest = finalDigest(tools[i]!)
  if (!digest) return
  const path = join(root, 'studio-' + digest.slice(0, 12) + '.mp4')
  try {
    if (await realpath(path) !== path) return
    const fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await fh.stat()
      if (!stat.isFile() || !stat.size || stat.mtimeMs < startedAt) return
      const hash = createHash('sha256')
      for await (const chunk of fh.createReadStream({ autoClose: false, end: stat.size - 1 })) hash.update(chunk)
      const after = await lstat(path)
      if (after.dev === stat.dev && after.ino === stat.ino && after.ctimeMs === stat.ctimeMs &&
          hash.digest('hex') === digest) return path
    } finally { await fh.close() }
  } catch { /* missing, moved or unreadable: do not guess a replacement */ }
}

/** Preserve the actual terminal failure and billing. Ship the verified original as
 * a partial answer through the same live + durable segment path, exactly once. */
export async function withStudioCutOnFailure(params: TurnAttemptParams, result: TurnSummary): Promise<TurnSummary> {
  const { session } = params
  if (session.channel !== 'webchat' || session._turnInternalCompact || session.runner.executionBackend ||
      !result.isError || result.stopReason === 'interrupted' || result.stopReason === 'aborted') return result
  const path = await verifiedStudioCut(result.tools, params.turnStartTime)
  if (!path || session._externalTurnAbort?.signal.aborted || result.assistantText.includes(path) ||
      params.retryAssistantSegments.some(s => s.text.includes(path))) return result
  const text = (result.assistantText ? '\n\n' : '') + '视频已合成，后续检查未完成。可直接下载原片，无需重新生成。\n\n' + path
  const ts = Date.now()
  const segments = result.assistantSegments.length || !result.assistantText
    ? result.assistantSegments : [{ index: 0, text: result.assistantText, ts }]
  const index = segments.length
  const messageId = params.assistantMessageId ? params.assistantMessageId + '-s' + index : undefined
  const segment = { index, text, ts, eventOrdinal: takeDurableEventOrdinal(session) }
  params.onEvent({ kind: 'block', block: { kind: 'text', text, ...(messageId ? { messageId } : {}) } })
  return { ...result, assistantText: result.assistantText + text, assistantSegments: [...segments, segment] }
}
