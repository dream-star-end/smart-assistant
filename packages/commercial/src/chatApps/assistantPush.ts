import { type Platform, hash, platforms } from './protocol.js'
import { type ChatPreferences, type ChatPushReceipt, quietNow } from './notifications.js'
import { ReplyOutcomeUnknown, ReplyDisconnected } from './replyOutcome.js'

interface Target {
  revision: string
  send: () => Promise<boolean>
}
type Outcome = ChatPushReceipt['outcome']
const priority: Outcome[] = ['unavailable', 'duplicate', 'failed', 'unknown', 'delivered']

export function uncertain(error: unknown) {
  return (
    error instanceof ReplyOutcomeUnknown ||
    (error instanceof Error &&
      (error.name === 'TimeoutError' ||
        error.name === 'AbortError' ||
        /ETIMEDOUT|ECONNRESET|timed? ?out|timeout/i.test(error.message)))
  )
}

// Store outcomes, never message contents. An uncertain ACK is not a safe
// reason to repeat a send or to try the backup. A known failure is.
export class AssistantPush {
  private receipts = new Map<string, Promise<Outcome>>()
  private async once(id: string, run: () => Promise<Outcome>): Promise<Outcome> {
    const previous = this.receipts.get(id)
    if (previous) {
      const status = await previous
      return status === 'delivered' ? 'duplicate' : status
    }
    const task = run().catch((): Outcome => 'failed')
    this.receipts.set(id, task)
    const outcome = await task
    if (outcome === 'unavailable' || outcome === 'failed') this.receipts.delete(id)
    if (this.receipts.size > 1024) this.receipts.delete(this.receipts.keys().next().value!)
    return outcome
  }

  async deliver(
    uid: string,
    outboundId: string,
    prefs: ChatPreferences,
    target: (p: Platform) => Target | undefined,
    opts?: { bypassQuiet?: boolean },
  ): Promise<ChatPushReceipt> {
    if (!opts?.bypassQuiet && quietNow(prefs)) return { delivered: 0, outcome: 'quiet' }
    const attempt = async (platform: Platform): Promise<Outcome> => {
      const dest = target(platform)
      if (!dest) return 'unavailable'
      const id = hash(JSON.stringify([uid, platform, dest.revision, outboundId]))
      return this.once(id, async () => {
        try {
          return (await dest.send()) ? 'delivered' : 'unavailable'
        } catch (error) {
          if (uncertain(error)) return 'unknown'
          return error instanceof ReplyDisconnected ? 'unavailable' : 'failed'
        }
      })
    }
    const { primary, backup } = prefs
    if (primary) {
      const outcome = await this.once(
        hash(JSON.stringify([uid, 'preferred', outboundId])),
        async () => {
          const first = await attempt(primary)
          if (!backup || (first !== 'failed' && first !== 'unavailable')) return first
          const second = await attempt(backup)
          return second === 'unavailable' ? first : second
        },
      )
      return { delivered: Number(outcome === 'delivered'), outcome }
    }
    const results = await Promise.all(platforms.map(attempt))
    return {
      delivered: results.filter((r) => r === 'delivered').length,
      outcome: priority[Math.max(...results.map((r) => priority.indexOf(r)))]!,
    }
  }
}
