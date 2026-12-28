// Shared path and header grammar only. Neither process needs the other side’s handlers.
export const SWARM_COMMAND_ROUTE_RE = /^\/api\/sessions\/([^/]+)\/swarm\/command\/?$/
export const SESSION_BG_COMMAND_ID_RE = /^[0-9]+-ocb_[0-9]+$/
export const INTERNAL_OFFICE_PREVIEW_PATH = '/internal/office-preview'
export const INTERNAL_OFFICE_PREVIEW_PAGE_PATH = '/internal/office-preview/page'
export const CONTAINER_PAGE_TOKEN_PREFIX = 'cph:'
export const INTERNAL_SWARM_COMMAND_PATH = '/internal/swarm/command'
export const INTERNAL_SWARM_USER_ID_HEADER = 'x-openclaude-user-id'
export const INTERNAL_SWARM_COMMAND_PATH_RE = /^\/internal\/swarm\/command(?:\/([^/]+))?\/?$/

/** Runtime capabilities are instance-owned. The shared route table sees only these entrypoints. */
export interface ContainerBridgeRoutes {
  readonly handleInternalOfficePreview: typeof import('../routes/officePreviewRoute.js').handleInternalOfficePreview
  readonly handleInternalOfficePreviewPage: typeof import('../routes/officePreviewRoute.js').handleInternalOfficePreviewPage
  readonly handleInternalSwarmCommand: typeof import('../routes/swarmCommandRoute.js').handleInternalSwarmCommand
}

export interface VerifiedSessionRoutes {
  readonly handleInternalUltraConsent: typeof import('../routes/sessionBackgroundRoute.js').handleInternalUltraConsent
  readonly handleInternalSessionBackgroundState: typeof import('../routes/sessionBackgroundRoute.js').handleInternalSessionBackgroundState
  readonly handleInternalSessionDelegateCancel: typeof import('../routes/sessionBackgroundRoute.js').handleInternalSessionDelegateCancel
  readonly handleInternalSessionBgCmdCancel: typeof import('../routes/sessionBackgroundRoute.js').handleInternalSessionBgCmdCancel
}
