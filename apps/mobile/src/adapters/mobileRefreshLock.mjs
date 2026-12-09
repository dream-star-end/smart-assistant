/**
 * Mobile RefreshLockAdapter: single-process in-memory per-profileId FIFO mutex.
 * Serializes concurrent refresh token rotations for the same profileId while allowing
 * independent profiles to refresh in parallel. Always releases on error/rejection.
 */
export function createMobileRefreshLockAdapter() {
  const tails = new Map() // profileId -> Promise<void>

  async function withRefreshLock(profileId, run) {
    if (typeof profileId !== 'string' || profileId.length === 0) {
      throw new TypeError('profileId must be a non-empty string')
    }
    if (typeof run !== 'function') {
      throw new TypeError('run callback must be a function')
    }

    const previous = tails.get(profileId) ?? Promise.resolve()
    let release
    const current = new Promise((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => current)
    tails.set(profileId, tail)

    await previous
    try {
      return await run()
    } finally {
      release()
      if (tails.get(profileId) === tail) {
        tails.delete(profileId)
      }
    }
  }

  return {
    withRefreshLock,
    activeLockCount: () => tails.size,
  }
}
