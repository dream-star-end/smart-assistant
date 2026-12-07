/**
 * Gateway-scoped registry for active and `paused_for_user` Roundtable sessions.
 */
import { randomUUID } from 'node:crypto'
import type { RoundtableSession } from './roundtableRuntime.js'

export class RoundtableManager {
  private bySessionKey = new Map<string, RoundtableSession>()
  private bySessionId = new Map<string, RoundtableSession>()

  register(session: RoundtableSession): void {
    this.bySessionKey.set(session.sessionKey, session)
    this.bySessionId.set(session.sessionId, session)
  }

  getBySessionKey(sessionKey: string): RoundtableSession | undefined {
    return this.bySessionKey.get(sessionKey)
  }

  getBySessionId(sessionId: string): RoundtableSession | undefined {
    return this.bySessionId.get(sessionId)
  }

  getPausedBySessionKey(sessionKey: string): RoundtableSession | undefined {
    const s = this.bySessionKey.get(sessionKey)
    return s && s.getStage() === 'paused_for_user' ? s : undefined
  }

  async interruptSession(sessionKey: string, reason = 'user_stop'): Promise<boolean> {
    const s = this.bySessionKey.get(sessionKey)
    if (!s) return false
    return s.interrupt(reason)
  }

  disposeSession(sessionKey: string): void {
    const s = this.bySessionKey.get(sessionKey)
    if (!s) return
    void s.interrupt('session_destroyed')
    this.bySessionKey.delete(sessionKey)
    if (this.bySessionId.get(s.sessionId) === s) {
      this.bySessionId.delete(s.sessionId)
    }
  }

  static newRoundtableId(): string {
    return `rt_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  }
}

let defaultRoundtableManager: RoundtableManager | null = null

export function setDefaultRoundtableManager(manager: RoundtableManager | null): void {
  defaultRoundtableManager = manager
}

export function getDefaultRoundtableManager(): RoundtableManager | null {
  return defaultRoundtableManager
}

export function getOrCreateDefaultRoundtableManager(): RoundtableManager {
  defaultRoundtableManager ??= new RoundtableManager()
  return defaultRoundtableManager
}
