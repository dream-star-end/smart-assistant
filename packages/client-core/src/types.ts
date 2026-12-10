/**
 * v5 client-core shared domain types barrel (OCV5-1185 P1-3A).
 *
 * Domain modules live under `./types/{session,auth,billing,sites,marketplace,taskboard,org,platform}.ts`.
 * This lossless type-only barrel preserves 100% backwards compatibility for `@openclaude/client-core/types`.
 */
export type * from './types/auth'
export type * from './types/billing'
export type * from './types/marketplace'
export type * from './types/org'
export type * from './types/platform'
export type * from './types/session'
export type * from './types/sites'
export type * from './types/taskboard'
