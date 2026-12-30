// Taskboard SQLite handle — 打开库、跑迁移、导出单例。
//
// 照抄 packages/storage/src/sessionsDb.ts 的开库范本:
//   better-sqlite3 + busy_timeout=10000 + journal_mode=WAL + 30min
//   wal_checkpoint(TRUNCATE) + process.exit 关库。
// 路径用 storage `paths.taskboardDb`,与 sessions.db 同目录。
//
// 测试必须传入显式路径(临时目录),禁止打到真实 ~/.openclaude。
// 单例 getTaskboardDb() 只给生产 / gateway 启动用。
//
// 坑:
//   - 每个 open 都跑 migrate,依赖 user_version 幂等,不要在外面再 exec 一遍 DDL。
//   - 测试库不要挂 process.exit / setInterval,否则 test runner 退不出去。
//   - ESM 下 paths 在 import 时就读 OPENCLAUDE_HOME,测试里后改 env 无效。

import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { ensureProjectMemoryLedger, ensureProjectSkillLedger } from '@openclaude/storage/project-board-schema'
import { paths } from '@openclaude/storage/paths'
import Database from 'better-sqlite3'
import {
  TASKBOARD_DDL_V1,
  TASKBOARD_DDL_V2,
  TASKBOARD_DDL_V11,
  TASKBOARD_SCHEMA_VERSION,
  type TaskboardDb,
} from './schema.js'
import { ensureSettingsRow } from './settings.js'

export {
  isTaskboardError,
  nowMs,
  newId,
  parseJsonArray,
  parseJsonArrayOrNull,
  stringifyJsonArray,
  boolToInt,
  intToBool,
  normalizeProjectKey,
  type TaskboardDb,
  TASKBOARD_SCHEMA_VERSION,
  PROJECT_KEY_RE,
  TASKBOARD_DDL_V1,
  TASKBOARD_DDL_V2,
  TASKBOARD_DDL_V11,
  TaskboardError,
  TaskboardVersionConflict,
  TaskboardNotFound,
  TaskboardLeaseHeld,
  TaskboardCrossProjectError,
  TaskboardCycleError,
  TaskboardSingleParentError,
  TaskboardDuplicateRelationError,
  TaskboardValidationError,
} from './schema.js'
export {
  createProject,
  getProject,
  getProjectByKey,
  listProjects,
  updateProject,
  archiveProject,
  type CreateProjectInput,
  type UpdateProjectInput,
} from './projects.js'
export { deriveProjectKey, ensureProjectById } from './ensureProject.js'
export {
  createTicket,
  getTicket,
  getTicketByIdentifier,
  getTicketByIdOrIdentifier,
  listTickets,
  countTicketsByTypeForBoardDefault,
  updateTicket,
  listReadyStageIds,
  type CreateTicketInput,
  type UpdateTicketPatch,
  type TicketListQuery,
} from './tickets.js'
export {
  createPipeline,
  getPipeline,
  listPipelines,
  getDefaultPipeline,
  updatePipeline,
  createStage,
  getStage,
  listStages,
  updateStage,
  deleteStage,
  reorderStages,
  type CreatePipelineInput,
  type UpdatePipelineInput,
  type CreateStageInput,
  type UpdateStageInput,
} from './pipelines.js'
export {
  getLatestRunMetadata,
  hasUnfinishedRun,
  insertRun,
  getRun,
  listRuns,
  updateRun,
  acquireLease,
  renewLease,
  settleLeaseRun,
  archiveExpiredRunOutput,
  releaseLease,
  reapExpiredLeases,
  getActiveLease,
  listRunsByIdsForTicket,
  type CreateRunInput,
  type UpdateRunPatch,
  type SettleLeaseRunPatch,
  type RunListQuery,
  type AcquireLeaseOptions,
} from './runs.js'
export {
  addRelation,
  getRelation,
  listRelations,
  removeRelation,
  removeRelationByEnds,
  type AddRelationInput,
} from './relations.js'
export {
  createComment,
  getComment,
  listComments,
  listCommentsByIdsForTicket,
  type CreateCommentInput,
} from './comments.js'
export {
  createActivity,
  getActivity,
  listActivities,
  listActivitiesByIdsForTicket,
  type CreateActivityInput,
} from './activity.js'
export {
  pipelineSeedId,
  stageSeedId,
  builtinTemplateId,
  parseBuiltinTemplateId,
  listBuiltinPipelineTemplates,
  getBuiltinPipelineTemplate,
  seedDefaultPipelines,
  listSeedStageNames,
  DEFAULT_PATROL_CRON,
  SEED_AGENT_IDS,
  type StageSeed,
  type SeedResult,
  type BuiltinPipelineTemplate,
  type BuiltinExecutionOptions,
} from './seed.js'
export {
  defaultSettings,
  ensureSettingsRow,
  getSettings,
  updateSettings,
  startOfLocalDayMs,
  getUsage,
  getUsageWithReferenceCosts,
  countTicketStageRunsToday,
  hasSkippedRunToday,
  countConsecutiveStageFailures,
  getStageCircuitSnapshot,
  type TaskboardSettings,
  type TaskboardUsage,
  type StageCircuitSnapshot,
} from './settings.js'
export {
  classifyRunCost,
  queryCostStats,
  ymdRangeMs,
  COST_GROUP_BY,
  type CostGroupBy,
  type CostCoverage,
  type CostSlice,
  type CostTotals,
  type CostBucket,
  type CostStatsQuery,
  type CostStatsResult,
  type CostClass,
} from './costStats.js'
export {
  getTemplate,
  listTemplates,
  createTemplateFromPipeline,
  deleteTemplate,
  applyTemplate,
  applyTemplates,
  TEMPLATE_SLUG_RE,
  type TemplateStageSnapshot,
  type PipelineTemplate,
  type CreateTemplateFromPipelineInput,
  type ApplyTemplateResult,
  type ApplyTemplateOptions,
} from './templates.js'
export {
  shanghaiMondayYmd,
  isoWeekLabel,
  periodFromMonday,
  currentWeekPeriod,
  periodFromIsoWeek,
  buildWeeklyReport,
  type WeeklyPeriod,
  type TicketFlow,
  type StageSpend,
  type BlockedItem,
  type FailedRunItem,
  type WeeklyReport,
  type WeeklyReportQuery,
} from './weeklyReport.js'

let _db: TaskboardDb | null = null
let _walTimer: ReturnType<typeof setInterval> | null = null

export function resolveTaskboardDbPath(): string {
  return paths.taskboardDb
}

/**
 * 按 user_version 往前推。v1 建全表;更高版本后续加 ALTER。
 * 重复调用安全:已达当前版本则直接返回。
 */
export function migrate(db: TaskboardDb): void {
  const initial = Number(db.pragma('user_version', { simple: true }) ?? 0)
  if (initial >= TASKBOARD_SCHEMA_VERSION) return

  const apply = db.transaction(() => {
    const current = Number(db.pragma('user_version', { simple: true }) ?? 0)
    if (current >= TASKBOARD_SCHEMA_VERSION) return
    if (current < 1) {
      db.exec(TASKBOARD_DDL_V1)
    }
    if (current < 2) {
      db.exec(TASKBOARD_DDL_V2)
    }
    if (current < 3) {
      // v3:阶段级模型覆盖。可空 = 沿用 agent 默认模型。已有行保持 NULL,不丢数据。
      db.exec('ALTER TABLE tb_pipeline_stage ADD COLUMN model TEXT')
    }
    if (current < 4) {
      // v4:补价因缺 agent 倍率字段而 fail-closed 时标不精确。可空 = 旧行未知。
      db.exec('ALTER TABLE tb_ticket_run ADD COLUMN cost_imprecise INTEGER')
    }
    if (current < 5) {
      db.exec('ALTER TABLE tb_project ADD COLUMN workspace_json TEXT')
      db.exec('ALTER TABLE tb_project ADD COLUMN context_version INTEGER NOT NULL DEFAULT 0')
    }
    if (current < 6) {
      ensureProjectMemoryLedger(db)
    }
    if (current < 7) {
      db.exec('ALTER TABLE tb_ticket_run ADD COLUMN context_snapshot_id TEXT')
      db.exec('ALTER TABLE tb_ticket_run ADD COLUMN context_sha256 TEXT')
      db.exec('ALTER TABLE tb_ticket_run ADD COLUMN context_version INTEGER')
    }
    if (current < 8) {
      ensureProjectSkillLedger(db)
    }
    if (current < 9) {
      // v9:幂等回填 skipped run 的 finished_at(OCV5-46)。
      db.exec(
        `UPDATE tb_ticket_run
            SET finished_at = COALESCE(started_at, created_at)
          WHERE status = 'skipped' AND finished_at IS NULL`,
      )
    }
    if (current < 10) {
      // v10:积压批准履历。可空 = 尚未批准或旧行未知。禁止破坏性迁移。
      // B2 原占 v9,与 B1 回填撞号,合入时让到 v10。
      db.exec('ALTER TABLE tb_ticket ADD COLUMN approved_by TEXT')
      db.exec('ALTER TABLE tb_ticket ADD COLUMN approved_at INTEGER')
    }
    if (current < 11) {
      // v11:补齐热路径索引（评论/租约回收/会话关联/反向关系/项目状态/来源会话）。
      db.exec(TASKBOARD_DDL_V11)
    }
    if (current < 12) {
      // v12:只计本票本站当前失败链已安排的自动重试。旧循环数含成功迭代，不能回填。
      db.exec('ALTER TABLE tb_ticket ADD COLUMN stage_retry_count INTEGER NOT NULL DEFAULT 0')
    }
    db.pragma(`user_version = ${TASKBOARD_SCHEMA_VERSION}`)
    ensureSettingsRow(db)
  })
  apply.immediate()
}

export function getSchemaVersion(db: TaskboardDb): number {
  return Number(db.pragma('user_version', { simple: true }) ?? 0)
}

export interface OpenTaskboardDbOptions {
  /** 生产单例才挂 WAL 定时器与 process.exit。测试保持 false。 */
  persistent?: boolean
  /** 只读打开边界：强制 query_only、不跑 WAL/migrate 写事务。 */
  readonly?: boolean
}

export function openTaskboardDb(dbPath: string, opts: OpenTaskboardDbOptions = {}): TaskboardDb {
  if (opts.readonly) {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 10_000 })
    try {
      db.pragma('busy_timeout = 10000')
      db.pragma('query_only = ON')
      return db
    } catch (err) {
      db.close()
      throw err
    }
  }
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new Database(dbPath, { timeout: 10_000 })
  try {
    db.pragma('busy_timeout = 10000')
    db.pragma('journal_mode = WAL')
    db.pragma('synchronous = NORMAL')
    db.pragma('foreign_keys = ON')
    migrate(db)
  } catch (err) {
    db.close()
    throw err
  }

  if (opts.persistent) {
    attachPersistentHooks(db)
  }
  return db
}

function attachPersistentHooks(db: TaskboardDb): void {
  if (_walTimer !== null) {
    clearInterval(_walTimer)
    _walTimer = null
  }
  _walTimer = setInterval(() => {
    try {
      db.pragma('wal_checkpoint(TRUNCATE)')
    } catch {
      /* 关库窗口里 checkpoint 失败可忽略 */
    }
  }, 30 * 60_000)
  _walTimer.unref()
  try {
    db.pragma('wal_checkpoint(TRUNCATE)')
  } catch {
    /* 首次 checkpoint 失败不阻断启动 */
  }
  process.on('exit', closeTaskboardDb)
}

/** 生产单例。测试请用 openTaskboardDb(临时路径)。 */
export function getTaskboardDb(): TaskboardDb {
  if (_db) return _db
  _db = openTaskboardDb(resolveTaskboardDbPath(), { persistent: true })
  return _db
}

export function closeTaskboardDb(): void {
  if (_walTimer !== null) {
    clearInterval(_walTimer)
    _walTimer = null
  }
  if (!_db) return
  try {
    _db.pragma('wal_checkpoint(TRUNCATE)')
    _db.close()
  } catch {
    /* 进程退出路径,关库失败不再抛 */
  }
  _db = null
}
