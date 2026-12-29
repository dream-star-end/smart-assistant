import type { ChatSocketDeps, SocketCtx } from './types'

type Operation =
  | 'remove session queue'
  | 'clear control'
  | 'clear dispatch'
  | 'release steer'
  | 'unsubscribe'
  | 'session sync'

/** One callback per operation, including batch deletion and host teardown.
 * Never log IDs or error objects: transport and storage errors can carry user data. */
export function onSocketFailure(ctx: SocketCtx, operation: Operation) {
  const epoch = ctx.lifecycleEpoch
  let reported = false
  return (error: unknown): void => {
    if (reported || ctx.lifecycleEpoch !== epoch) return
    if (typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError') return
    if (operation === 'session sync' && ctx.isBrowserOnline === false) return
    reported = true
    console.warn('[socketCore] failed:', operation)
  }
}

/** These hints are fire-and-forget. A host may complete synchronously or reject asynchronously. */
export function syncSessionInBackground(
  ctx: SocketCtx,
  ...args: Parameters<NonNullable<ChatSocketDeps['syncSession']>>
): void {
  const result = ctx.deps.syncSession?.(...args)
  if (result && typeof result !== 'boolean') {
    void Promise.resolve(result).catch(onSocketFailure(ctx, 'session sync'))
  }
}
