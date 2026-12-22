import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  APP_ROLE_EXISTS_SQL,
  DEFAULT_COMMERCIAL_LOCK_TIMEOUT,
  DEFAULT_COMMERCIAL_STATEMENT_TIMEOUT,
  MigrationDirectiveError,
  MigrationIntegrityError,
  READ_SESSION_ROLE_SQL,
  READ_SESSION_TIMEOUTS_SQL,
  SET_SESSION_GUC_SQL,
  type SqlQueryExecutor,
  applySingleMigration,
  assertNoExplicitTransactionControl,
  assertUnmanagedTestRunAllowed,
  buildCommercialTimeoutStatements,
  buildScopedAppGrantStatements,
  isRestrictedAuthorityObject,
  isTopLevelTransactionControlStatement,
  loadDefaultLegacyFreezeVersions,
  parseMigrationDirectives,
  runMigrations,
  shouldInjectCommercialGuards,
  stripOuterTransactionBlockForLegacy,
  verifyIntegrity,
  verifyManualApplyOrder,
} from '../db/migrate.js'
import { validateMigrationCatalog, verifyOrderDependencies } from '../db/migrationOrder.js'
import { FlavorIdentityError, type FlavorIdentity, type FlavorManifest } from '../flavor/assertFlavor.js'

function makeManifest(flavor: 'commercial' | 'selfhost'): FlavorManifest {
  return {
    schema: 1,
    flavor,
    sourceCommit: 'a'.repeat(40),
    builder: flavor === 'commercial' ? 'deploy-v5.sh' : 'deploy-v5-selfhost.sh',
    expectedHosts: flavor === 'commercial' ? ['kl-mirror'] : ['v3-dev-sg'],
    expectedRoots: [flavor === 'commercial' ? '/opt/openclaude/v5' : '/opt/openclaude/selfhost'],
    expectedDbNames: [flavor === 'commercial' ? 'openclaude_v5' : 'openclaude_selfhost'],
    guardGeneration: 1,
  }
}

interface FakeClientOptions {
  failOnSubstring?: string
  failOnRestore?: boolean
  failOnRoleRestore?: boolean
  prevLockTimeout?: string
  prevStatementTimeout?: string
  currentUser?: string
  sessionUser?: string
  appRoleExists?: boolean
}

function makeFakeClient(opts: FakeClientOptions = {}): {
  client: SqlQueryExecutor
  executed: Array<{ sql: string; values?: unknown[] }>
} {
  const executed: Array<{ sql: string; values?: unknown[] }> = []
  const client: SqlQueryExecutor = {
    async query(sql: string, values?: unknown[]) {
      executed.push(values === undefined ? { sql } : { sql, values })
      if (opts.failOnRestore && sql === SET_SESSION_GUC_SQL) {
        throw new Error('restore session GUC failed')
      }
      if (
        opts.failOnRoleRestore &&
        (sql === 'RESET ROLE' || (sql.startsWith('SET ROLE ') && sql.includes(opts.currentUser ?? '')))
      ) {
        throw new Error('restore session role failed')
      }
      if (opts.failOnSubstring && sql.includes(opts.failOnSubstring)) {
        throw new Error(`boom on: ${opts.failOnSubstring}`)
      }
      if (sql === READ_SESSION_TIMEOUTS_SQL) {
        return {
          rows: [
            {
              lock_timeout: opts.prevLockTimeout ?? '7s',
              statement_timeout: opts.prevStatementTimeout ?? '45s',
            },
          ],
        }
      }
      if (sql === READ_SESSION_ROLE_SQL) {
        return {
          rows: [
            {
              current_user: opts.currentUser ?? 'postgres',
              session_user: opts.sessionUser ?? 'postgres',
            },
          ],
        }
      }
      if (sql === APP_ROLE_EXISTS_SQL) {
        return { rows: [{ exists: opts.appRoleExists ?? true }] }
      }
      return { rows: [] }
    },
  }
  return { client, executed }
}

describe('shouldInjectCommercialGuards & F2 非托管库名硬门', () => {
  test('仅 commercial 且非 v5-selfhost profile 时开启商业 GUC 注入', () => {
    const commercialId: FlavorIdentity = {
      status: 'ok',
      flavor: 'commercial',
      manifest: makeManifest('commercial'),
      manifestPath: '/tmp/flavor.manifest.json',
    }
    const selfhostId: FlavorIdentity = {
      status: 'ok',
      flavor: 'selfhost',
      manifest: makeManifest('selfhost'),
      manifestPath: '/tmp/flavor.manifest.json',
    }
    const skippedId: FlavorIdentity = { status: 'skipped', reason: 'no-manifest' }

    assert.equal(shouldInjectCommercialGuards(commercialId, ''), true)
    assert.equal(shouldInjectCommercialGuards(commercialId, null), true)
    assert.equal(shouldInjectCommercialGuards(commercialId, 'v5-commercial'), true)
    assert.equal(shouldInjectCommercialGuards(commercialId, 'v5-selfhost'), false)
    assert.equal(shouldInjectCommercialGuards(selfhostId, 'v5-selfhost'), false)
    assert.equal(shouldInjectCommercialGuards(selfhostId, ''), false)
    assert.equal(shouldInjectCommercialGuards(skippedId, ''), false)
  })

  test('F2: 无 manifest 时即使传入 allowUnmanagedForTest=true,非 _test 库仍无条件拒绝', () => {
    for (const nonTestDb of ['openclaude_v5', 'openclaude_prod', 'postgres', '']) {
      assert.throws(
        () =>
          assertUnmanagedTestRunAllowed({
            liveDbName: nonTestDb,
            requireManagedIdentity: false,
            allowUnmanagedForTest: true,
          }),
        FlavorIdentityError,
        `must reject non-test DB ${nonTestDb}`,
      )
    }
    assert.doesNotThrow(() =>
      assertUnmanagedTestRunAllowed({
        liveDbName: 'openclaude_test',
        requireManagedIdentity: false,
        allowUnmanagedForTest: true,
      }),
    )
    assert.throws(
      () =>
        assertUnmanagedTestRunAllowed({
          liveDbName: 'openclaude_test',
          requireManagedIdentity: true,
          allowUnmanagedForTest: true,
        }),
      FlavorIdentityError,
    )
  })
})

describe('F1: 显式声明对象授权指令(废除 pg_class 竞态快照)与 0144 受限权威表硬拒', () => {
  test('无声明时默认 0 隐式授权;显式声明 -- app-grant-table/sequence 仅生成声明项 GRANT', () => {
    const plain = parseMigrationDirectives('CREATE TABLE private_tbl (id INT);\n')
    assert.deepEqual(plain.appGrantTables, [])
    assert.deepEqual(plain.appGrantSequences, [])
    assert.deepEqual(buildScopedAppGrantStatements({ tables: [], sequences: [] }), [])

    const declared = parseMigrationDirectives(
      [
        '-- lock-timeout: 10s',
        '-- statement-timeout: 300s',
        '-- app-grant-table: new_feature_items',
        '-- app-grant-sequence: new_feature_items_id_seq',
        'CREATE TABLE new_feature_items (id BIGSERIAL PRIMARY KEY);',
      ].join('\n'),
    )
    assert.deepEqual(declared.appGrantTables, ['new_feature_items'])
    assert.deepEqual(declared.appGrantSequences, ['new_feature_items_id_seq'])
    assert.deepEqual(
      buildScopedAppGrantStatements({
        tables: declared.appGrantTables,
        sequences: declared.appGrantSequences,
      }),
      [
        'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public."new_feature_items" TO openclaude_app',
        'GRANT USAGE, SELECT ON SEQUENCE public."new_feature_items_id_seq" TO openclaude_app',
      ],
    )
  })

  test('F1: 声明受限 0144 权威表/序列、非法标识符、重复声明或与 skip-auto-app-grant 混写一律 fail-closed', () => {
    for (const restricted of [
      'model_catalog',
      'model_aliases',
      'model_security_epoch',
      'model_runtime_requirements',
      'model_authority_deploy_state',
      'model_authority_custom',
    ]) {
      assert.equal(isRestrictedAuthorityObject(restricted), true)
      assert.throws(
        () => parseMigrationDirectives(`-- app-grant-table: ${restricted}\nSELECT 1;\n`),
        MigrationDirectiveError,
        `must reject restricted table ${restricted}`,
      )
      assert.throws(
        () => parseMigrationDirectives(`-- app-grant-sequence: ${restricted}_seq\nSELECT 1;\n`),
        MigrationDirectiveError,
        `must reject restricted seq ${restricted}_seq`,
      )
    }

    for (const bad of [
      '-- app-grant-table: foo; DROP TABLE users',
      '-- app-grant-table: UpperCase',
      '-- app-grant-table: ',
      '-- app-grant-table: a\n-- app-grant-table: a',
      '-- app-grant-sequence: s1\n-- app-grant-sequence: s1',
      '-- skip-auto-app-grant\n-- app-grant-table: demo_a',
    ]) {
      assert.throws(
        () => parseMigrationDirectives(`${bad}\nSELECT 1;\n`),
        MigrationDirectiveError,
        `must reject: ${bad}`,
      )
    }
  })
})

describe('F6: PostgreSQL 全量顶层事务控制语句检测', () => {
  test('拦截 BEGIN / START TRANSACTION / COMMIT / END / ABORT / ROLLBACK / PREPARE TRANSACTION 全变体', () => {
    for (const badSql of [
      'CREATE TABLE a(id INT);\nCOMMIT;\n',
      'CREATE TABLE a(id INT);\nCOMMIT WORK;\n',
      'CREATE TABLE a(id INT);\nCOMMIT TRANSACTION AND CHAIN;\n',
      'CREATE TABLE a(id INT);\nEND;\n',
      'CREATE TABLE a(id INT);\nEND WORK;\n',
      'CREATE TABLE a(id INT);\nEND TRANSACTION;\n',
      'CREATE TABLE a(id INT);\nABORT;\n',
      'CREATE TABLE a(id INT);\nABORT TRANSACTION;\n',
      'CREATE TABLE a(id INT);\nROLLBACK;\n',
      'CREATE TABLE a(id INT);\nROLLBACK WORK;\n',
      "CREATE TABLE a(id INT);\nPREPARE TRANSACTION 'tx1';\n",
      'BEGIN ISOLATION LEVEL SERIALIZABLE;\nSELECT 1;\n',
      'START TRANSACTION;\nSELECT 1;\n',
      '/* block comment */\n-- line comment\nEND;\n',
    ]) {
      assert.throws(
        () => assertNoExplicitTransactionControl(badSql, '20261202010203_bad_tx'),
        MigrationDirectiveError,
        `must reject: ${badSql}`,
      )
    }
  })

  test('放行 DO $$ BEGIN ... END $$;、CREATE FUNCTION ... BEGIN ... END、SAVEPOINT 与 ROLLBACK TO SAVEPOINT', () => {
    const safeSql = [
      'DO $$ BEGIN PERFORM 1; END $$;',
      'DO $tag$ BEGIN PERFORM 2; END $tag$;',
      'CREATE OR REPLACE FUNCTION fn_ok() RETURNS VOID LANGUAGE plpgsql AS $$ BEGIN RETURN; END; $$;',
      'SAVEPOINT sp1;',
      'ROLLBACK TO SAVEPOINT sp1;',
      'ROLLBACK WORK TO sp1;',
      'ROLLBACK TRANSACTION TO SAVEPOINT sp1;',
      'RELEASE SAVEPOINT sp1;',
      "SELECT 'COMMIT; END; ABORT;' AS literal;",
    ].join('\n')
    assert.doesNotThrow(() =>
      assertNoExplicitTransactionControl(safeSql, '20261202010203_safe_tx'),
    )
    assert.equal(isTopLevelTransactionControlStatement('ROLLBACK TO SAVEPOINT sp1'), false)
    assert.equal(isTopLevelTransactionControlStatement('END WORK'), true)

    const legacy = '-- 0055\nBEGIN;\nALTER TABLE t ADD COLUMN x INT;\nCREATE INDEX idx_x ON t(x);\nCOMMIT;\n'
    const stripped = stripOuterTransactionBlockForLegacy(legacy)
    assert.doesNotMatch(stripped, /\bBEGIN\b|\bCOMMIT\b/i)
  })
})

describe('parseMigrationDirectives & buildCommercialTimeoutStatements', () => {
  test('默认超时与 header 覆写、SQL 中段注释忽略、非法超时值 fail-closed', () => {
    const def = parseMigrationDirectives('CREATE TABLE t(id INT);\n')
    assert.deepEqual(def, {
      noTransaction: false,
      lockTimeout: DEFAULT_COMMERCIAL_LOCK_TIMEOUT,
      statementTimeout: DEFAULT_COMMERCIAL_STATEMENT_TIMEOUT,
      skipAutoAppGrant: false,
      appGrantTables: [],
      appGrantSequences: [],
    })

    const mid = parseMigrationDirectives(
      'SELECT 1;\n-- lock-timeout: 10s\n-- app-grant-table: late_ignored\n',
    )
    assert.equal(mid.lockTimeout, '3s')
    assert.deepEqual(mid.appGrantTables, [])

    assert.deepEqual(
      buildCommercialTimeoutStatements({ lockTimeout: '10s', statementTimeout: '300s' }, 'local'),
      ["SET LOCAL lock_timeout = '10s'", "SET LOCAL statement_timeout = '300s'"],
    )

    for (const badHeader of [
      "-- lock-timeout: 10s'; DROP TABLE users; --",
      '-- lock-timeout: 0',
      '-- lock-timeout: -5s',
      '-- statement-timeout: 99d',
      '-- lock-timeout: 3s\n-- lock-timeout: 10s',
    ]) {
      assert.throws(
        () => parseMigrationDirectives(`${badHeader}\nSELECT 1;\n`),
        MigrationDirectiveError,
      )
    }
  })
})

describe('applySingleMigration F1 显式幂等授权 + B7/W-B 会话 GUC 与原有效角色恢复/销毁', () => {
  test('commercial 新时间戳迁移仅对显式声明的表/序列授权,未声明时零 GRANT', async () => {
    const { client, executed } = makeFakeClient()
    const sql = [
      '-- app-grant-table: demo_a',
      '-- app-grant-sequence: demo_a_id_seq',
      'CREATE TABLE demo_a (id BIGSERIAL PRIMARY KEY);',
    ].join('\n')
    const res = await applySingleMigration(client, {
      version: '20261202010203_demo_a',
      sql,
      commercialGuards: true,
      ownerRole: 'openclaude',
    })

    assert.deepEqual(res, {
      grantedTables: ['demo_a'],
      grantedSequences: ['demo_a_id_seq'],
    })
    assert.deepEqual(
      executed.map((e) => e.sql),
      [
        'BEGIN',
        'SET LOCAL ROLE "openclaude"',
        "SET LOCAL lock_timeout = '3s'",
        "SET LOCAL statement_timeout = '60s'",
        sql,
        APP_ROLE_EXISTS_SQL,
        'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public."demo_a" TO openclaude_app',
        'GRANT USAGE, SELECT ON SEQUENCE public."demo_a_id_seq" TO openclaude_app',
        'INSERT INTO schema_migrations(version) VALUES ($1)',
        'COMMIT',
      ],
    )

    // 未声明 -- app-grant-* 的建表/数据迁移产出 0 条 GRANT
    const noDecl = makeFakeClient()
    const r2 = await applySingleMigration(noDecl.client, {
      version: '20261202010204_private_only',
      sql: 'CREATE TABLE internal_only (id INT);',
      commercialGuards: true,
    })
    assert.deepEqual(r2, { grantedTables: [], grantedSequences: [] })
    assert.ok(!noDecl.executed.some((e) => e.sql.includes('GRANT ')))
  })

  test('B7 + W-B: -- no-transaction 保存并恢复原会话 GUC 与原有效角色(非盲目 RESET ROLE),恢复失败标记连接销毁', async () => {
    // 调用前连接已动态 SET ROLE prev_custom_role (session_user = postgres)
    const { client, executed } = makeFakeClient({
      prevLockTimeout: '7s',
      prevStatementTimeout: '45s',
      currentUser: 'prev_custom_role',
      sessionUser: 'postgres',
    })
    const sql = [
      '-- no-transaction',
      '-- lock-timeout: 10s',
      '-- statement-timeout: 300s',
      '-- app-grant-table: notx_tbl',
      'CREATE TABLE IF NOT EXISTS notx_tbl (id INT);',
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_notx ON notx_tbl(id);',
    ].join('\n')

    const res = await applySingleMigration(client, {
      version: '20261202010205_demo_idx',
      sql,
      commercialGuards: true,
      ownerRole: 'openclaude',
    })
    assert.deepEqual(res, { grantedTables: ['notx_tbl'], grantedSequences: [] })

    // 必须恢复为原有效角色 prev_custom_role(而不是盲目 RESET ROLE 到 postgres!)
    assert.ok(
      executed.some((e) => e.sql === 'SET ROLE "prev_custom_role"'),
      'must restore original dynamic effective role',
    )
    assert.ok(
      executed.some((e) => e.sql === SET_SESSION_GUC_SQL && e.values?.[0] === 'lock_timeout' && e.values?.[1] === '7s'),
    )

    // 角色恢复失败时标记连接 dirty 销毁且保留主错
    const dirty: unknown[] = []
    const failRestore = makeFakeClient({
      failOnSubstring: 'FAIL_HERE',
      failOnRoleRestore: true,
      currentUser: 'prev_custom_role',
      sessionUser: 'postgres',
    })
    await assert.rejects(
      () =>
        applySingleMigration(failRestore.client, {
          version: '20261202010206_fail_role_restore',
          sql: '-- no-transaction\nCREATE INDEX CONCURRENTLY FAIL_HERE ON notx_tbl(id);',
          commercialGuards: true,
          ownerRole: 'openclaude',
          onConnectionDirty: (err) => dirty.push(err),
        }),
      /boom on: FAIL_HERE/,
    )
    assert.ok(dirty.length > 0, 'role restore failure must mark connection dirty for destruction')
  })

  test('selfhost (commercialGuards=false) 自动跳过默认商业超时与显式对象授权，但尊重显式 -- statement-timeout 指令并恢复会话 GUC', async () => {
    const txRun = makeFakeClient()
    const txSql = '-- app-grant-table: sh_a\nCREATE TABLE sh_a (id INT);'
    await applySingleMigration(txRun.client, {
      version: '20261202010209_sh_a',
      sql: txSql,
      commercialGuards: false,
    })
    assert.deepEqual(
      txRun.executed.map((e) => e.sql),
      ['BEGIN', txSql, 'INSERT INTO schema_migrations(version) VALUES ($1)', 'COMMIT'],
    )

    // -- no-transaction 显式声明 -- statement-timeout 时，selfhost 同样放宽并恢复会话超时（避免被连接池 30s 误杀）
    const noTxRun = makeFakeClient({ prevStatementTimeout: '30s' })
    const noTxSql = [
      '-- no-transaction',
      '-- statement-timeout: 10min',
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_sh_big ON sh_a (id);',
    ].join('\n')
    await applySingleMigration(noTxRun.client, {
      version: '20261222063000_sh_big_idx',
      sql: noTxSql,
      commercialGuards: false,
    })
    assert.deepEqual(
      noTxRun.executed.map((e) => ({ sql: e.sql, values: e.values })),
      [
        { sql: READ_SESSION_TIMEOUTS_SQL, values: undefined },
        { sql: "SET statement_timeout = '10min'", values: undefined },
        { sql: noTxSql.slice(0, -1), values: undefined },
        { sql: 'INSERT INTO schema_migrations(version) VALUES ($1)', values: ['20261222063000_sh_big_idx'] },
        { sql: SET_SESSION_GUC_SQL, values: ['statement_timeout', '30s'] },
      ],
    )

    // 恢复失败时标记连接 dirty 销毁
    const dirty: unknown[] = []
    const failRestore = makeFakeClient({ failOnRestore: true, prevStatementTimeout: '30s' })
    await assert.rejects(
      () =>
        applySingleMigration(failRestore.client, {
          version: '20261222063001_sh_big_idx_dirty',
          sql: noTxSql,
          commercialGuards: false,
          onConnectionDirty: (err) => dirty.push(err),
        }),
      /restore session GUC failed/,
    )
    assert.equal(dirty.length, 1)
  })
})

describe('B2/F3/F4: 冻结清单双向校验 + 手工历史链完备门', () => {
  test('B2: requireManagedIdentity=true 且无 manifest 时在连库/DDL 前直接 fail-closed', async () => {
    await assert.rejects(
      () => runMigrations({ requireManagedIdentity: true, flavor: { manifestPath: '/nonexistent/flavor.manifest.json' } }),
      FlavorIdentityError,
    )
  })

  test('F4: 双向集合校验同时拒绝多余 0353 与缺失冻结历史文件', async () => {
    const freeze = await loadDefaultLegacyFreezeVersions()
    assert.ok(freeze.size >= 330)

    const withNewLegacy = [...freeze, '0353_audit_fixture']
    const v1 = validateMigrationCatalog(withNewLegacy, {
      legacyFreezeVersions: freeze,
      enforceLegacyFreeze: true,
      requireExactLegacyFreezeSet: true,
    })
    assert.equal(v1.length, 1)
    assert.equal(v1[0]!.code, 'UNFROZEN_LEGACY_4DIGIT')

    const missingOne = [...freeze].filter((v) => v !== '0352_commercial_sites_overhaul_p0_p2')
    const v2 = validateMigrationCatalog(missingOne, {
      legacyFreezeVersions: freeze,
      enforceLegacyFreeze: true,
      requireExactLegacyFreezeSet: true,
    })
    assert.equal(v2.length, 1)
    assert.equal(v2[0]!.code, 'MISSING_FROZEN_LEGACY_4DIGIT')
  })

  test('F3: 历史 4 位未跑齐前禁止跳过中间历史号或提前执行首个时间戳迁移;跑齐后允许同代时间戳乱序', () => {
    const files = [
      { version: '0001_init', file: '0001_init.sql' },
      { version: '0002_second', file: '0002_second.sql' },
      { version: '20261202100000_branch_a', file: '20261202100000_branch_a.sql' },
      { version: '20261202120000_branch_b', file: '20261202120000_branch_b.sql' },
    ]
    // 仅跑了 0001,尚未跑 0002 → 禁止提前跑时间戳
    assert.throws(
      () => verifyManualApplyOrder(files, new Set(['0001_init']), '20261202120000_branch_b'),
      (err: unknown) => err instanceof MigrationIntegrityError && /0002_second/.test(err.message),
    )
    // 空库 → 禁止跳过 0001 直接跑 0002
    assert.throws(
      () => verifyManualApplyOrder(files, new Set(), '0002_second'),
      (err: unknown) => err instanceof MigrationIntegrityError && /0001_init/.test(err.message),
    )
    // 0001 与 0002 都已跑齐 → 允许先跑 branch_b,再补跑较早时间戳 branch_a
    assert.doesNotThrow(() =>
      verifyManualApplyOrder(files, new Set(['0001_init', '0002_second']), '20261202120000_branch_b'),
    )
    assert.doesNotThrow(() =>
      verifyManualApplyOrder(
        files,
        new Set(['0001_init', '0002_second', '20261202120000_branch_b']),
        '20261202100000_branch_a',
      ),
    )
    assert.doesNotThrow(() =>
      verifyIntegrity(files, new Set(['0001_init', '0002_second', '20261202120000_branch_b'])),
    )
    assert.equal(
      verifyOrderDependencies(
        [{ version: '20261202120000_branch_b', sql: '-- order-dependency: 20261202100000_branch_a\nSELECT 1;\n' }],
        new Set(['0001_init', '0002_second']),
      ).length,
      1,
    )
  })
})
