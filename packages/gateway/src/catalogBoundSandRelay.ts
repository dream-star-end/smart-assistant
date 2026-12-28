// Both the gateway and the master's external proxy use the same concrete
// relay. Importing it must not construct a Gateway or a SessionManager.
import { CursorSandRelay as CursorSandRelayBase } from './engine/cursorSandRelay.js'
import { triggerLocalCatalogRefreshOnConfigChanged } from './modelCatalogClient.js'

export {
  CURSOR_SAND_DIRECT_CLIENT_VERSION,
  CURSOR_SAND_DIRECT_CLIENT_SOURCE,
  classifyRelayTerminalCode,
  isSandRoutableModel,
  isNonRetryableUpstreamReason,
  stripNonRetryableMarker,
  describeUpstreamError,
  type CursorSandServeResult,
  type CursorSandUsage,
  type RelayCredentialKind,
  type UpstreamErrorInfo,
  type ServeMessagesOptions,
  type UsageEvidence,
  type TerminalEvidence,
} from './engine/cursorSandRelay.js'

// Both gateway consumers (container and external proxy) always share the
// catalog client's synchronous invalidation trigger, even on passthrough.
export class CursorSandRelay extends CursorSandRelayBase {
  protected onConfigChanged(): void {
    triggerLocalCatalogRefreshOnConfigChanged('cursor_relay_passthrough_409')
  }
}
