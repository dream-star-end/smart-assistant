import { randomUUID } from 'node:crypto'
import { OcBashJobManager } from './ocBashJobManager.js'
import { localCliProcessGroupTracker } from './localCliTools.js'

/**
 * Per-connection oc_bash state (OCV5-1153): the daemon serves many sessions from one
 * process, so job managers, their env and their tracked process groups must be
 * owned by the connection — never the process-wide default manager built from the
 * daemon's own `process.env`.
 */
export interface LocalCliSession {
  readonly manager: OcBashJobManager
  /** Reap only this connection's job groups; other connections are untouched. */
  shutdown(opts?: { preserveSurvivors?: boolean }): void
}

export function createLocalCliSession(env: NodeJS.ProcessEnv, sessionKey?: string): LocalCliSession {
  const owned = new Set<number>()
  const seq = randomUUID().slice(0, 8)
  const manager = new OcBashJobManager({
    env,
    ...(sessionKey ? { sessionKey } : {}),
    leaseId: `oc_bash_lease_${process.pid}_${seq}`,
    envId: `oc-bash-${process.pid}-${seq}`,
    trackProcessGroup: (pid: number) => {
      owned.add(pid)
      localCliProcessGroupTracker.track(pid)
    },
    untrackProcessGroup: (pid: number | undefined) => {
      if (pid) owned.delete(pid)
      localCliProcessGroupTracker.untrack(pid)
    },
  })
  return {
    manager,
    shutdown(opts) {
      manager.shutdown({ preserveSurvivors: opts?.preserveSurvivors ?? true })
      for (const pid of owned) {
        try {
          process.kill(-pid, 'SIGKILL')
        } catch (err) {
          void err
        }
        localCliProcessGroupTracker.untrack(pid)
      }
      owned.clear()
    },
  }
}
