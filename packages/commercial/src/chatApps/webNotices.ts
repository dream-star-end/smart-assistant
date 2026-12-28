import { hash } from './protocol.js'

type Claim = { timer?: ReturnType<typeof setTimeout> }
type Ready = { completedAt: Date; eligible: boolean }
const waits = [3000, 3000, 6000, 12000, 24000]

export function webTaskNotice(
  id: string,
  peer: string,
  at?: Date,
  base?: string,
  zone = 'Asia/Taipei',
) {
  const when = at
    ? new Intl.DateTimeFormat('zh-CN', {
        timeZone: zone,
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
        timeZoneName: 'shortOffset',
      }).format(at)
    : ''
  const link = base && /^web[A-Za-z0-9_-]{1,80}$/.test(peer) ? `\n${base}/s/${peer}` : ''
  return `从简任务 #${id.slice(0, 6).toUpperCase()} 已完成${when ? ` · ${when}` : ''}。请登录从简查看原会话。${link}`
}

// The Web terminal frame can beat its dispatch commit. Only recheck a
// not-yet-terminal row. Never retry an attempted platform send on a timer.
export class WebNotices {
  private claims = new Map<string, Claim>()
  clear() {
    for (const entry of this.claims.values()) clearTimeout(entry.timer)
    this.claims.clear()
  }
  schedule(
    uid: string,
    peer: string,
    message: string,
    check: (() => Promise<Ready | undefined>) | undefined,
    deliver: (id: string, completedAt?: Date) => Promise<unknown>,
  ) {
    const id = hash(JSON.stringify([uid, peer, message]))
    if (this.claims.has(id)) return
    if (this.claims.size >= 1024) {
      const oldest = this.claims.keys().next().value!
      clearTimeout(this.claims.get(oldest)?.timer)
      this.claims.delete(oldest)
    }
    const entry: Claim = {}
    this.claims.set(id, entry)
    const run = async (step: number) => {
      let at: Date | undefined
      if (check) {
        const row = await check().catch(() => undefined)
        if (this.claims.get(id) !== entry) return
        if (!row) {
          if (step + 1 < waits.length) later(step + 1)
          else this.claims.delete(id)
          return
        }
        if (!row.eligible) return
        at = row.completedAt
      }
      await deliver(id, at)
    }
    const later = (step: number) => {
      entry.timer = setTimeout(() => {
        void run(step).catch(() => {})
      }, waits[step])
      entry.timer.unref()
    }
    later(0)
  }
}
