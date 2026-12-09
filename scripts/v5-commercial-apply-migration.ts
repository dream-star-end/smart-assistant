#!/usr/bin/env tsx
/**
 * v5-commercial-apply-migration.ts — 商业版受控人工单文件迁移入口 (OCV5-964 / B2 / F1 / F3 / F4)。
 *
 * 保留人工双锁(session advisory lock 54729267713)、备份与 owner 角色审批纪律
 * (绝不开启 AUTO_MIGRATE),同时直接复用 `packages/commercial/src/db/migrate.ts` 执行器:
 *   1. 正向验证商业 `flavor.manifest.json` + 会话 `openclaude.migration_profile` 非 selfhost
 *   2. 强制必填 `--owner-role <role>` 并实查 `current_user`/可切换有效 owner
 *   3. 强制将 `--file` 绑定到已验证候选商业制品根下的 `packages/commercial/src/db/migrations/`(非 symlink)
 *   4. 始终加载 `scripts/migration-legacy-freeze.json` 执行双向精确冻结校验、历史链完备门与 14 位前缀去重
 *   5. `--dry-run` 严格零写库(仅 `to_regclass` 只读探测 `schema_migrations`,绝不提前建表)
 *   6. 仅对 `20\d{12}_*` 迁移文件头显式声明的 `-- app-grant-table:`/`-- app-grant-sequence:`
 *      幂等授 `openclaude_app`,永久拒绝 0144 模型权威受限表,零并发多授、零重试漏授
 *
 * 用法:
 *   npx tsx scripts/v5-commercial-apply-migration.ts \
 *     --file "$CANDIDATE_RELEASE/packages/commercial/src/db/migrations/<YYYYMMDDHHMMSS_name.sql>" \
 *     --manifest "$CANDIDATE_RELEASE/flavor.manifest.json" \
 *     --owner-role openclaude \
 *     [--dry-run] [--fail-if-applied] [--json]
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { closePool } from '../packages/commercial/src/db/index.js'
import {
  applyCommercialManualMigration,
  formatMigrationFailureForLog,
} from '../packages/commercial/src/db/migrate.js'

export interface ManualApplyCliArgs {
  filePath: string
  manifestPath?: string
  ownerRole: string
  dryRun: boolean
  failIfApplied: boolean
  asJson: boolean
}

export function parseManualApplyArgs(argv: string[]): ManualApplyCliArgs | 'help' {
  let filePath = ''
  let manifestPath: string | undefined
  let ownerRole = ''
  let dryRun = false
  let failIfApplied = false
  let asJson = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--file') {
      filePath = argv[++i] ?? ''
    } else if (arg === '--manifest') {
      manifestPath = argv[++i] ?? ''
    } else if (arg === '--owner-role') {
      ownerRole = argv[++i] ?? ''
    } else if (arg === '--dry-run') {
      dryRun = true
    } else if (arg === '--fail-if-applied') {
      failIfApplied = true
    } else if (arg === '--json') {
      asJson = true
    } else if (arg === '-h' || arg === '--help') {
      return 'help'
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }

  if (!filePath) {
    throw new Error('--file <migration.sql> is required')
  }
  if (!ownerRole) {
    throw new Error('--owner-role <role> is required (e.g. --owner-role openclaude)')
  }
  return { filePath, manifestPath, ownerRole, dryRun, failIfApplied, asJson }
}

export async function runManualApplyCli(argv: string[]): Promise<number> {
  const parsed = parseManualApplyArgs(argv)
  if (parsed === 'help') {
    console.log(
      'Usage: v5-commercial-apply-migration.ts --file <migration.sql> --owner-role <role> [--manifest <path>] [--dry-run] [--fail-if-applied] [--json]',
    )
    return 0
  }

  const result = await applyCommercialManualMigration({
    filePath: parsed.filePath,
    ownerRole: parsed.ownerRole,
    dryRun: parsed.dryRun,
    failIfApplied: parsed.failIfApplied,
    flavor: parsed.manifestPath ? { manifestPath: parsed.manifestPath, required: true } : { required: true },
  })

  if (parsed.asJson) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    console.log(
      `[v5-commercial-apply-migration] ${result.status}: ${result.version} ` +
        `(ownerRole=${result.ownerRole}, needsBootstrap=${result.needsBootstrap}, ` +
        `lock_timeout=${result.directives.lockTimeout}, statement_timeout=${result.directives.statementTimeout}, ` +
        `noTransaction=${result.directives.noTransaction}, grantedTables=${result.grantedTables.length}, grantedSequences=${result.grantedSequences.length})`,
    )
  }
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runManualApplyCli(process.argv.slice(2))
    .then(async (code) => {
      await closePool()
      process.exit(code)
    })
    .catch(async (err) => {
      console.error(
        `[v5-commercial-apply-migration] FAILED: ${formatMigrationFailureForLog(err)}`,
      )
      try {
        await closePool()
      } catch {
        // ignore close errors
      }
      process.exit(1)
    })
}
