/**
 * Dependency-inversion port decoupling L3 `account-pool/remoteBrainPool.ts` from L6
 * `gateway-shell` (`@openclaude/gateway`) and L3 `gateway-runtime`
 * (`@openclaude/gateway/cc5-container-runtime`) (OCV5-1152).
 *
 * Uses type-only imports so `account-pool` has zero runtime coupling to `@openclaude/gateway`;
 * wired at startup by `bootstrap/modules/sandboxAndRemotePoolModule.ts`.
 */

import type {
  assertRemoteCcInteractiveRunner,
  loadBoxBridgeMod,
} from '@openclaude/gateway'
import type { defaultRemoteCcTarget } from '@openclaude/gateway/cc5-container-runtime'

export interface RemoteCcGatewayPort {
  readonly assertRemoteCcInteractiveRunner: typeof assertRemoteCcInteractiveRunner
  readonly loadBoxBridgeMod: typeof loadBoxBridgeMod
  readonly defaultRemoteCcTarget: typeof defaultRemoteCcTarget
}
