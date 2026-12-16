/**
 * OCP-01 LimitRegistry declarations for SQLite/PG chat projects and project assets
 * (`sessionsDbProjects.ts`). Replaces module-level hardcoded numeric constants with
 * audited limits carrying explicit tier, unit, rationale, and onHit action.
 */
import {
  type LimitDeclaration,
  type LimitHitHandler,
  type LimitRegistry,
  createLimitRegistry,
} from '@openclaude/kernel'

export const SESSIONS_DB_PROJECTS_LIMIT_IDS = {
  chatProjectNameMax: 'sessions_db_projects.chat_project.name_max_chars',
  chatProjectInstructionsMax: 'sessions_db_projects.chat_project.instructions_max_chars',
  chatProjectColorMax: 'sessions_db_projects.chat_project.color_max_chars',
  chatProjectPerUserLimit: 'sessions_db_projects.chat_project.per_user_limit',
  chatProjectInstructionsInjectMax:
    'sessions_db_projects.chat_project.instructions_inject_max_chars',
  assetNameMax: 'sessions_db_projects.asset.name_max_chars',
  assetExcerptMax: 'sessions_db_projects.asset.excerpt_max_chars',
  assetMimeMax: 'sessions_db_projects.asset.mime_max_chars',
  assetSessionIdMax: 'sessions_db_projects.asset.session_id_max_chars',
  assetPerProjectLimit: 'sessions_db_projects.asset.per_project_limit',
  assetListLimitMax: 'sessions_db_projects.asset.list_limit_max',
  assetPinnedInjectMax: 'sessions_db_projects.asset.pinned_inject_max',
  assetSearchLimitMax: 'sessions_db_projects.asset.search_limit_max',
  assetSearchQueryMax: 'sessions_db_projects.asset.search_query_max_chars',
  assetProjectSearchLimitMax: 'sessions_db_projects.asset.project_search_limit_max',
  assetProjectSearchQueryMax: 'sessions_db_projects.asset.project_search_query_max_chars',
} as const

export const SESSIONS_DB_PROJECTS_LIMITS: readonly LimitDeclaration[] = Object.freeze([
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.chatProjectNameMax,
    domain: 'sessions_db_projects.chat_project',
    tier: 'L1_protocol',
    unit: 'chars',
    rationale:
      'Cap chat project display name length for sidebar layout and SQLite/PG API validation parity',
    onHit: 'fail_loud',
    owner: 'storage-projects',
    tunable: false,
    value: 60,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.chatProjectInstructionsMax,
    domain: 'sessions_db_projects.chat_project',
    tier: 'L2_budget',
    unit: 'chars',
    rationale:
      'Bound stored per-project custom instructions length so prompt assembly token budget remains predictable',
    onHit: 'fail_loud',
    owner: 'storage-projects',
    tunable: true,
    value: 4_000,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.chatProjectColorMax,
    domain: 'sessions_db_projects.chat_project',
    tier: 'L1_protocol',
    unit: 'chars',
    rationale:
      'Bound project accent color token/hex string length to reject malformed or oversized metadata payloads',
    onHit: 'fail_loud',
    owner: 'storage-projects',
    tunable: false,
    value: 24,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.chatProjectPerUserLimit,
    domain: 'sessions_db_projects.chat_project',
    tier: 'L2_budget',
    unit: 'projects',
    rationale:
      'Cap active chat projects per user to bound sidebar full-list queries and per-tenant storage growth',
    onHit: 'fail_loud',
    owner: 'storage-projects',
    tunable: true,
    value: 100,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.chatProjectInstructionsInjectMax,
    domain: 'sessions_db_projects.chat_project',
    tier: 'L2_budget',
    unit: 'chars',
    rationale:
      'Cap sanitized project instructions injected into model context to preserve turn prompt token budget',
    onHit: 'truncate_with_ref',
    owner: 'storage-projects',
    tunable: true,
    value: 4_000,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.assetNameMax,
    domain: 'sessions_db_projects.asset',
    tier: 'L1_protocol',
    unit: 'chars',
    rationale:
      'Cap project asset display filename length to keep DB indexes, UI cards, and prompt indexes compact',
    onHit: 'fail_loud',
    owner: 'storage-projects',
    tunable: false,
    value: 200,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.assetExcerptMax,
    domain: 'sessions_db_projects.asset',
    tier: 'L2_budget',
    unit: 'chars',
    rationale:
      'Truncate stored project asset text excerpt so FTS/LIKE search rows and metadata responses stay bounded',
    onHit: 'truncate_with_ref',
    owner: 'storage-projects',
    tunable: true,
    value: 2_000,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.assetMimeMax,
    domain: 'sessions_db_projects.asset',
    tier: 'L1_protocol',
    unit: 'chars',
    rationale:
      'Enforce RFC-aligned MIME type string length ceiling when validating uploaded or generated asset metadata',
    onHit: 'fail_loud',
    owner: 'storage-projects',
    tunable: false,
    value: 128,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.assetSessionIdMax,
    domain: 'sessions_db_projects.asset',
    tier: 'L1_protocol',
    unit: 'chars',
    rationale:
      'Cap originating session identifier length on asset records to match session primary key schema bounds',
    onHit: 'fail_loud',
    owner: 'storage-projects',
    tunable: false,
    value: 128,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.assetPerProjectLimit,
    domain: 'sessions_db_projects.asset',
    tier: 'L2_budget',
    unit: 'assets',
    rationale:
      'Cap logical asset count per chat project to bound per-project SQLite/PG queries and version scans',
    onHit: 'fail_loud',
    owner: 'storage-projects',
    tunable: true,
    value: 500,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.assetListLimitMax,
    domain: 'sessions_db_projects.asset',
    tier: 'L1_protocol',
    unit: 'items',
    rationale:
      'Cap single-call project asset list page size to keep HTTP responses and client rendering bounded',
    onHit: 'paginate',
    owner: 'storage-projects',
    tunable: true,
    value: 500,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.assetPinnedInjectMax,
    domain: 'sessions_db_projects.asset',
    tier: 'L2_budget',
    unit: 'assets',
    rationale:
      'Bound number of pinned project asset index entries injected into each turn system prompt',
    onHit: 'truncate_with_ref',
    owner: 'storage-projects',
    tunable: true,
    value: 20,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.assetSearchLimitMax,
    domain: 'sessions_db_projects.asset',
    tier: 'L1_protocol',
    unit: 'items',
    rationale:
      'Cap cross-project asset search result rows per query to keep Cmd+K search latency predictable',
    onHit: 'paginate',
    owner: 'storage-projects',
    tunable: true,
    value: 50,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.assetSearchQueryMax,
    domain: 'sessions_db_projects.asset',
    tier: 'L1_protocol',
    unit: 'chars',
    rationale:
      'Truncate cross-project asset search query strings to bound LIKE pattern compilation and scan cost',
    onHit: 'truncate_with_ref',
    owner: 'storage-projects',
    tunable: false,
    value: 200,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.assetProjectSearchLimitMax,
    domain: 'sessions_db_projects.asset',
    tier: 'L1_protocol',
    unit: 'items',
    rationale:
      'Cap single-project asset search hits returned per tool or API call to keep result payloads concise',
    onHit: 'paginate',
    owner: 'storage-projects',
    tunable: true,
    value: 20,
  }),
  Object.freeze({
    id: SESSIONS_DB_PROJECTS_LIMIT_IDS.assetProjectSearchQueryMax,
    domain: 'sessions_db_projects.asset',
    tier: 'L1_protocol',
    unit: 'chars',
    rationale:
      'Truncate in-project asset search query strings to bound SQL LIKE pattern matching overhead',
    onHit: 'truncate_with_ref',
    owner: 'storage-projects',
    tunable: false,
    value: 200,
  }),
])

export function createSessionsDbProjectsLimitRegistry(
  onLimitHit?: LimitHitHandler,
): LimitRegistry {
  return createLimitRegistry({
    initial: SESSIONS_DB_PROJECTS_LIMITS,
    onLimitHit,
  })
}

export const sessionsDbProjectsLimits: LimitRegistry = createSessionsDbProjectsLimitRegistry()
