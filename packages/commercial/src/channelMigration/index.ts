// channelMigration — v3 → v5 用户「切换即迁移」子系统。
//
// 分层(见 deploy/v5/DATA-MIGRATION-RUNBOOK.md):
//   channelState  权威源单一读写(users.v5_migrated_at)+ 状态机
//   audit         v5_migration_audit 写入
//   sessionsMigrate  L2 master 会话历史 per-user 行迁移(commercial 侧包装)
//   volumesMigrate   L3 每用户容器卷迁移(rsync)
//   cutover       P5 切换栅栏编排 + 路由/门控判定

export {
  normUid,
  isMigratedToV5,
  migratedUserIds,
  getChannelState,
  markSeeding,
  markMigrating,
  markMigrated,
  rollbackToV3,
  releaseSeeding,
  abortInflight,
  routeChannelForUser,
  v3MayServe,
  type V5MigrationStatus,
  type UserChannelState,
  type TransitionResult,
  type V3ServeGate,
} from "./channelState.js";
export { auditStart, auditFinish, withAudit, type MigrationPhase, type AuditHandle } from "./audit.js";
export { migrateUserSessions, V3_MASTER_HOME, type SessionsMigrationOutcome } from "./sessionsMigrate.js";
export {
  isDockerNotFound,
  assertV3VolumesOnSelfHost,
  normalizeMigratedSkillOwnership,
  migrateUserVolumes,
  type VolumesMigrationDeps,
  type RoleMigrationOutcome,
  type VolumesMigrationOutcome,
} from "./volumesMigrate.js";
export {
  defaultQuiesceV3,
  cutoverUser,
  preseedUser,
  rollbackUser,
  type CutoverDeps,
  type CutoverResult,
} from "./cutover.js";
