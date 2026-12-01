import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  MIGRATION_VERSION_RE,
  extractMigrationPrefix,
  isLegacyMigrationVersion,
  isTimestampMigrationVersion,
} from '../db/migrationOrder.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const MIGRATIONS_DIR = path.resolve(here, '../db/migrations')

// 历史遗留同号对,冻结名单:这些序号各有两个文件共存,runner 按全名排序、
// ledger 记全名,机械上无害,但破坏"next = max+1"开号约定。只冻结,不许新增
// (2026-07-17 一天内三起并行批撞号,0163 双开实际合入 canonical 后才被发现)。
const GRANDFATHERED_DUPLICATE_PREFIXES = new Set(['0102', '0103', '0130', '0134', '0135'])
const FROZEN_APPLIED_FORK_DUPLICATES = new Map<string, ReadonlySet<string>>([
  ['0246', new Set([
    '0246_chat_project_board_bind.sql',
    '0246_ungate_cursor_opus_fable_picker.sql',
  ])],
  ['0247', new Set([
    '0247_cursor_opus_48.sql',
    '0247_open_cursor_grok_opus48.sql',
  ])],
])

describe('migration numbering gate', () => {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql'))

  test('每个迁移文件名符合 4 位历史号或 14 位 UTC 时间戳格式', () => {
    for (const f of files) {
      const version = f.slice(0, -'.sql'.length)
      assert.match(
        version,
        MIGRATION_VERSION_RE,
        `迁移文件名必须形如 NNNN_name.sql 或 20YYYYMMDDHHMMSS_name.sql: ${f}`,
      )
    }
  })

  test('禁止新增同号迁移(存量同号对已冻结)', () => {
    const byPrefix = new Map<string, string[]>()
    for (const f of files) {
      const prefix = extractMigrationPrefix(f.slice(0, -'.sql'.length))
      byPrefix.set(prefix, [...(byPrefix.get(prefix) ?? []), f])
    }
    for (const [prefix, names] of byPrefix) {
      if (names.length === 1) continue
      const exactFork = FROZEN_APPLIED_FORK_DUPLICATES.get(prefix)
      assert.ok(
        GRANDFATHERED_DUPLICATE_PREFIXES.has(prefix) || exactFork !== undefined,
        `迁移序号 ${prefix} 出现 ${names.length} 个文件(${names.join(', ')})。` +
          `新迁移请使用 scripts/v5-migration-claim.sh 生成唯一 14 位 UTC 时间戳;`,
      )
      assert.equal(
        names.length,
        2,
        `冻结的同号对 ${prefix} 只允许历史存量的 2 个文件,不许继续叠加: ${names.join(', ')}`,
      )
      if (exactFork) {
        assert.deepEqual(
          new Set(names),
          exactFork,
          `已上线 fork ${prefix} 只豁免精确文件组合,不允许同号替换`,
        )
      }
    }
  })

  test('冻结名单不含已消亡的序号(防名单腐化)', () => {
    const prefixes = new Set(files.map((f) => extractMigrationPrefix(f.slice(0, -'.sql'.length))))
    for (const prefix of [
      ...GRANDFATHERED_DUPLICATE_PREFIXES,
      ...FROZEN_APPLIED_FORK_DUPLICATES.keys(),
    ]) {
      assert.ok(prefixes.has(prefix), `冻结名单中的 ${prefix} 已不存在,应从名单移除`)
    }
  })

  test('时间戳迁移合法性、前缀提取、排序在 0356 之后、以及非法时间戳拒绝', () => {
    assert.equal(MIGRATION_VERSION_RE.test('0356_sites_overhaul_p0_p2'), true)
    assert.equal(MIGRATION_VERSION_RE.test('20261202010203_new_feat'), true)
    assert.equal(isLegacyMigrationVersion('0356_sites_overhaul_p0_p2'), true)
    assert.equal(isTimestampMigrationVersion('0356_sites_overhaul_p0_p2'), false)
    assert.equal(isTimestampMigrationVersion('20261202010203_new_feat'), true)
    assert.equal(isLegacyMigrationVersion('20261202010203_new_feat'), false)

    assert.equal(extractMigrationPrefix('0356_sites_overhaul_p0_p2'), '0356')
    assert.equal(extractMigrationPrefix('20261202010203_new_feat'), '20261202010203')

    const ordered = [
      '20261202010203_branch_b',
      '0356_legacy_tail',
      '20261202010100_branch_a',
      '0001_init',
    ].sort()
    assert.deepEqual(ordered, [
      '0001_init',
      '0356_legacy_tail',
      '20261202010100_branch_a',
      '20261202010203_branch_b',
    ])

    for (const bad of [
      '2026120201020_thirteen_digits',
      '202612020102034_fifteen_digits',
      '19991231235959_not_20_prefix',
      '21261202010203_not_20_prefix',
      '20261202010203_UpperCase',
      '20261202010203_bad-hyphen',
      '20261202010203__leading_underscore',
      '356_three_digits',
    ]) {
      assert.equal(MIGRATION_VERSION_RE.test(bad), false, `should reject ${bad}`)
      assert.equal(isTimestampMigrationVersion(bad), false, `should not be timestamp: ${bad}`)
      assert.throws(() => extractMigrationPrefix(bad), /invalid migration version/)
    }
  })
})
