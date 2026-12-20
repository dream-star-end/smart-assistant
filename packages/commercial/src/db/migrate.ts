import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PoolClient } from "pg";
import {
  FlavorIdentityError,
  type FlavorIdentity,
  assertFlavorForMigrate,
  assertFlavorIdentity,
  profileIsSelfhost,
  type FlavorSignals,
} from "../flavor/assertFlavor.js";
import { getPool } from "./index.js";
import { formatMigrationFailureForLog } from "./migrationErrorFormat.js";
import {
  MIGRATION_VERSION_RE,
  isTimestampMigrationVersion,
  verifyOrderDependencies,
} from "./migrationOrder.js";
import {
  TEST_DB_NAME_RE,
  validateOwnerRole,
  type MigrationDirectives,
  MigrationDirectiveError,
  MigrationIntegrityError,
  parseMigrationDirectives,
  assertNoExplicitTransactionControl,
  SCHEMA_MIGRATIONS_EXISTS_SQL,
  quotePgIdent,
} from "./migrateDirectives.js";
export {
  splitSqlStatements,
  DEFAULT_COMMERCIAL_LOCK_TIMEOUT,
  DEFAULT_COMMERCIAL_STATEMENT_TIMEOUT,
  MIGRATION_TIMEOUT_VALUE_RE,
  PG_ROLE_IDENT_RE,
  PG_OBJECT_IDENT_RE,
  TEST_DB_NAME_RE,
  RESTRICTED_AUTHORITY_TABLES,
  isRestrictedAuthorityObject,
  quotePgIdent,
  APP_ROLE_EXISTS_SQL,
  SCHEMA_MIGRATIONS_EXISTS_SQL,
  READ_SESSION_ROLE_SQL,
  READ_SESSION_TIMEOUTS_SQL,
  SET_SESSION_GUC_SQL,
  buildScopedAppGrantStatements,
  stripLeadingSqlComments,
  isTopLevelTransactionControlStatement,
  stripOuterTransactionBlockForLegacy,
  assertNoExplicitTransactionControl,
  type MigrationDirectives,
  type SqlQueryResult,
  type SqlQueryExecutor,
  buildCommercialTimeoutStatements,
  parseMigrationDirectives,
  MigrationIntegrityError,
  MigrationDirectiveError,
} from "./migrateDirectives.js";
import { verifyEffectiveOwnerRole, safeRollback, applySingleMigration } from "./migrateExecution.js";
export { type ApplySingleMigrationResult, applySingleMigration } from "./migrateExecution.js";
import {
  type MigrationsOptions,
  type MigrationResult,
  type TestCatalogMode,
  listMigrations,
  assertCatalogValid,
  verifyManualApplyOrder,
  verifyIntegrity,
  assertOrderDependencies,
} from "./migrateCatalog.js";
export {
  type TestCatalogMode,
  type MigrationsOptions,
  type MigrationResult,
  defaultLegacyFreezePath,
  loadDefaultLegacyFreezeVersions,
  verifyManualApplyOrder,
  verifyIntegrity,
} from "./migrateCatalog.js";

/**
 * 迁移系统(T-02)。
 *
 * - 迁移文件:`packages/commercial/src/db/migrations/NNNN_*.sql`
 *   文件名前缀 4 位数字,按 lexical(等价 numeric)顺序应用
 * - 版本表 `schema_migrations(version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ)`
 *   `version` = 文件名去除 `.sql` 扩展名,例如 `0001_init_users_auth`
 * - 每个迁移文件在独立事务中应用:
 *     BEGIN → 执行整个 SQL → INSERT schema_migrations → COMMIT
 *   任一失败 → ROLLBACK,该迁移的 DDL 全部回退(Postgres 支持事务 DDL)
 * - 用 pg_advisory_lock 串行化多进程/多实例的并发迁移,避免竞态
 *
 * 安全规约:
 * - 不自动 ROLLBACK 已 applied 的迁移(不可逆操作不应被框架隐式回滚)
 * - 完整性校验:
 *     (a) schema_migrations 中已 applied 的 version 必须在目录里有对应 `.sql`,
 *         否则抛错(防止有人删掉历史 migration 文件造成静默漂移)
 *     (b) 新增的 .sql 文件版本号必须严格大于所有已 applied 的版本
 *         (防止回填编号 0003,而 0005 已经跑过这种 "out-of-order" 状态)
 *     (c) 待应用迁移若在文件头声明了 `-- order-dependency: <version>`,那条依赖
 *         必须已 applied 或同批在目录里;否则在 apply 任何一支之前 fail-closed。
 *         (b) 只能在**受害方**部署时才炸,且报错落在无辜的分支上;(c) 让占大号的
 *         那支在自己部署时就先炸,错误信息直接指出该先合并哪一支。
 * - 允许编号不连续(例如 0001、0005、0010):项目有时会预留号段,
 *   硬要求"不跳号"太僵;但"新插入的版本号必须 > max(applied)"足以防止漂移
 *
 * 并发:
 * - 整个 migrate 用 *同一个* 持锁 client(client A)串行执行所有 migration
 *   事务;不再借第二个 client 跑 tx。这样避免在 pool 容量紧张(极端情况 max=1)时
 *   A 等 B 的资源死锁边界
 *
 * 设计注意:
 * - migrate 由 CLI(`npm run migrate:commercial`)或启动时自动执行
 * - 测试可以传 `{ dir }` 指向临时目录,跑不同迁移集
 */

export const SCHEMA_MIGRATIONS_DDL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version    TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)
`;

/**
 * pg advisory lock 的 key。64-bit int,取一个项目私有的常量。
 * 选值:SHA-1('openclaude-commercial.migrate') 前 8 字节截成 bigint。
 * 这里直接硬编码一个独特 magic 常量,简单够用。
 */
const MIGRATE_ADVISORY_LOCK_ID = 0x0c_be_1e_5a_01n; // 'openclaude' + magic

/** 内部:默认迁移目录。 */
function defaultMigrationsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.join(here, "migrations");
}

/**
 * 仅在商业版身份确立且非 `v5-selfhost` 会话 profile 时启用商业安全 GUC 与
 * 显式声明 `openclaude_app` 幂等 GRANT 注入;selfhost / 未携带 flavor manifest 的测试跳过。
 */
export function shouldInjectCommercialGuards(
  identity: FlavorIdentity,
  dbProfile: string | null | undefined,
): boolean {
  return (
    identity.status === "ok" &&
    identity.flavor === "commercial" &&
    !profileIsSelfhost(dbProfile)
  );
}

function isNodeTestRunnerProcess(): boolean {
  return (
    Boolean(process.env.NODE_TEST_CONTEXT) ||
    process.env.NODE_ENV === "test" ||
    process.execArgv.includes("--test") ||
    process.argv.some((arg) => /\.test\.[cm]?[jt]s$/.test(arg))
  );
}

/**
 * F2: 校验无 manifest 的非托管测试例外。
 * 必须同时满足「显式测试授权」且「本条真实连接实查 `current_database()` 匹配 `/_test$/`」;
 * 任何非 `_test` 数据库无 manifest 时一律在首条 DDL 前无条件拒绝。
 */
export function assertUnmanagedTestRunAllowed(params: {
  liveDbName: string | undefined;
  requireManagedIdentity?: boolean;
  allowUnmanagedForTest?: boolean;
}): void {
  if (params.requireManagedIdentity === true) {
    throw new FlavorIdentityError(
      "managed migration runner requires a valid flavor.manifest.json",
    );
  }
  const dbName = params.liveDbName;
  if (!dbName || !TEST_DB_NAME_RE.test(dbName)) {
    throw new FlavorIdentityError(
      `refusing unmanaged migration run without flavor.manifest.json against non-test database \`${dbName ?? ""}\` (must end with _test)`,
    );
  }
  if (params.allowUnmanagedForTest !== true && !isNodeTestRunnerProcess()) {
    throw new FlavorIdentityError(
      `refusing unmanaged migration run against \`${dbName}\` without explicit test authorization`,
    );
  }
}

/** 同一持锁连接逐版本执行迁移，出错立即停止。 */
export async function runMigrations(
  opts: MigrationsOptions = {},
): Promise<MigrationResult> {
  const flavorSignals = opts.flavor ?? {};
  const ownerRole = validateOwnerRole(opts.ownerRole);
  // Identity without a session first: env/DATABASE_URL spoof fails before connect.
  const pre = await assertFlavorIdentity(flavorSignals);
  if (pre.status !== "ok" && opts.requireManagedIdentity === true) {
    throw new FlavorIdentityError(
      "managed migration runner requires a valid flavor.manifest.json (refusing unmanaged DDL run; pass --allow-unmanaged-test only against a *_test database)",
    );
  }
  const dir = opts.dir ?? defaultMigrationsDir();
  const pool = getPool();

  // 拿一个独立 client,用它持有 session-level advisory lock,整个 migrate 期间独占。
  const client = await pool.connect();
  let unlockError: unknown;
  let dirtyConnectionError: unknown;
  try {
    let resolvedIdentity: FlavorIdentity = pre;
    let resolvedDbProfile = flavorSignals.dbProfile ?? "";
    const session = await client.query<{ current_database: string; migration_profile: string }>(
      "SELECT current_database() AS current_database, current_setting('openclaude.migration_profile', true) AS migration_profile",
    );
    const liveDbName = session.rows[0]?.current_database;
    const dbName = flavorSignals.dbName ?? liveDbName;
    const dbProfile = flavorSignals.dbProfile ?? session.rows[0]?.migration_profile ?? "";
    resolvedDbProfile = dbProfile;
    if (!dbName) {
      throw new FlavorIdentityError("current_database() returned empty");
    }
    if (pre.status === "ok") {
      resolvedIdentity = await assertFlavorForMigrate({ ...flavorSignals, dbName, dbProfile });
    } else {
      // F2: 非托管模式强制要求「实查连接库名匹配 /_test$/」且「显式测试授权」,绝不以测试标志放行非测试库
      assertUnmanagedTestRunAllowed({
        liveDbName,
        requireManagedIdentity: opts.requireManagedIdentity,
        allowUnmanagedForTest: opts.allowUnmanagedForTest,
      });
    }
    if (opts.testCatalogMode !== undefined && (!liveDbName || !TEST_DB_NAME_RE.test(liveDbName))) {
      throw new FlavorIdentityError(
        `testCatalogMode=${opts.testCatalogMode} is forbidden against non-test database \`${liveDbName ?? ""}\``,
      );
    }
    const commercialGuards = shouldInjectCommercialGuards(resolvedIdentity, resolvedDbProfile);

    // 先确保 schema_migrations 表存在。身份/会话 profile 已在同一连接上验证。
    await client.query(SCHEMA_MIGRATIONS_DDL);

    await client.query("SELECT pg_advisory_lock($1)", [MIGRATE_ADVISORY_LOCK_ID]);
    try {
      return await runMigrationsInner(
        client,
        dir,
        { ...opts, ownerRole },
        commercialGuards,
        pre.status === "ok",
        liveDbName ?? "",
        (err) => {
          if (dirtyConnectionError === undefined) dirtyConnectionError = err;
        },
      );
    } finally {
      try {
        await client.query("SELECT pg_advisory_unlock($1)", [MIGRATE_ADVISORY_LOCK_ID]);
      } catch (err) {
        unlockError = err;
        // eslint-disable-next-line no-console
        console.error(
          `[commercial/migrate] advisory_unlock failed (ignored to preserve original error): ${formatMigrationFailureForLog(err)}`,
        );
      }
    }
  } finally {
    const destroyErr = dirtyConnectionError ?? unlockError;
    if (destroyErr !== undefined) {
      // B7: 若会话 GUC/角色恢复失败或 advisory_unlock 失败,必须销毁连接,绝不还回连接池
      client.release(destroyErr instanceof Error ? destroyErr : new Error(String(destroyErr)));
    } else {
      client.release();
    }
  }
}

export interface CommercialManualApplyOptions {
  /** 要执行的单个迁移文件路径(.sql,必须位于已验证商业制品迁移根下且非 symlink)。 */
  filePath: string;
  /** 仅限 `_test` 测试库覆写迁移目录;生产路径固定绑定到 manifest 所在商业制品的 migrations 目录。 */
  dir?: string;
  /** Flavor identity signals(必须正向证明 commercial 且非 v5-selfhost)。 */
  flavor?: FlavorSignals;
  /** 必填 owner 角色(例如 `openclaude`,实查 `current_user` 或校验可 `SET LOCAL ROLE`)。 */
  ownerRole: string;
  /** 仅做严格只读预检(零写库,绝不建 schema_migrations 表)。 */
  dryRun?: boolean;
  /** 若该迁移已在 schema_migrations 中,设为 true 时抛错而非幂等跳过。 */
  failIfApplied?: boolean;
  /** 可选冻结 4 位清单(默认始终加载 scripts/migration-legacy-freeze.json)。 */
  legacyFreezeVersions?: ReadonlySet<string>;
  /** 仅限 `_test` 测试库的子集/合成目录策略;生产库永远执行双向精确冻结校验。 */
  testCatalogMode?: TestCatalogMode;
}

export interface CommercialManualApplyResult {
  version: string;
  status: "applied" | "already-applied" | "dry-run";
  needsBootstrap: boolean;
  ownerRole: string;
  directives: MigrationDirectives;
  grantedTables: string[];
  grantedSequences: string[];
}

/**
 * 商业版受控单文件人工迁移执行器(B2/F1/F3/F4):
 * - 强制正向证明商业 `flavor.manifest.json` + 非 `v5-selfhost` 会话 profile;
 * - 强制必填并实查 `--owner-role`;
 * - `--file` 必须是非 symlink 普通文件且位于已验证商业制品迁移根下;
 * - `--dry-run` 严格零写库(仅 `to_regclass` 探测,不执行 `CREATE TABLE IF NOT EXISTS schema_migrations`);
 * - 始终加载冻结清单并强制历史 4 位链跑齐后才允许执行时间戳迁移(禁止跳号/跨代锁死);
 * - 100% 复用 `applySingleMigration` 执行超时注入、显式声明对象精准幂等授权与限时短事务记账。
 */
async function prepareCommercialManualApplyContext(opts: CommercialManualApplyOptions) {
  const ownerRole = validateOwnerRole(opts.ownerRole);
  if (!ownerRole) {
    throw new MigrationDirectiveError(
      "ownerRole is required for commercial manual migration apply (e.g. --owner-role openclaude)",
    );
  }

  const absFile = path.resolve(opts.filePath);
  let fileStat: Awaited<ReturnType<typeof lstat>>;
  try {
    fileStat = await lstat(absFile);
  } catch {
    throw new MigrationIntegrityError(`migration file does not exist: ${absFile}`);
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    throw new MigrationIntegrityError(
      `migration file must be a regular non-symlink file: ${absFile}`,
    );
  }
  const realFile = await realpath(absFile);
  const fileName = path.basename(absFile);
  if (!fileName.endsWith(".sql")) {
    throw new MigrationIntegrityError(`migration file must end with .sql: ${absFile}`);
  }
  const version = fileName.slice(0, -".sql".length);
  if (!MIGRATION_VERSION_RE.test(version)) {
    throw new MigrationIntegrityError(
      `invalid migration filename \`${fileName}\` (must match NNNN_snake_case.sql or 20YYYYMMDDHHMMSS_snake_case.sql)`,
    );
  }

  const sql = await readFile(realFile, "utf8");
  const directives = parseMigrationDirectives(sql);
  if (!directives.noTransaction && isTimestampMigrationVersion(version)) {
    assertNoExplicitTransactionControl(sql, version);
  }

  const flavorSignals = opts.flavor ?? {};
  const pre = await assertFlavorIdentity({ ...flavorSignals, required: true });
  if (pre.status !== "ok" || pre.flavor !== "commercial") {
    throw new FlavorIdentityError(
      `commercial manual apply requires verified commercial flavor manifest (got ${pre.status === "ok" ? pre.flavor : pre.reason})`,
    );
  }

  const artifactRoot = path.dirname(await realpath(pre.manifestPath));
  const artifactMigrationsDir = path.join(
    artifactRoot,
    "packages",
    "commercial",
    "src",
    "db",
    "migrations",
  );
  const dir = opts.dir ? path.resolve(opts.dir) : artifactMigrationsDir;
  let realDir: string;
  try {
    const dirStat = await lstat(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new MigrationIntegrityError(`migrations dir must be a real directory: ${dir}`);
    }
    realDir = await realpath(dir);
  } catch (err) {
    if (err instanceof MigrationIntegrityError) throw err;
    throw new MigrationIntegrityError(`migrations dir unreadable: ${dir}`);
  }
  if (path.dirname(realFile) !== realDir) {
    throw new MigrationIntegrityError(
      `migration file ${realFile} is outside verified migrations directory ${realDir}`,
    );
  }

  const files = await listMigrations(realDir);
  if (!files.some((f) => f.version === version)) {
    throw new MigrationIntegrityError(`target migration ${fileName} not found in dir ${realDir}`);
  }
  return { ownerRole, version, sql, directives, flavorSignals, artifactMigrationsDir, realDir, files };
}

async function verifyManualApplySessionAndCatalog(
  client: PoolClient,
  opts: CommercialManualApplyOptions,
  ctx: Awaited<ReturnType<typeof prepareCommercialManualApplyContext>>,
): Promise<void> {
  const session = await client.query<{ current_database: string; migration_profile: string }>(
    "SELECT current_database() AS current_database, current_setting('openclaude.migration_profile', true) AS migration_profile",
  );
  const liveDbName = session.rows[0]?.current_database;
  const dbName = ctx.flavorSignals.dbName ?? liveDbName;
  const dbProfile = ctx.flavorSignals.dbProfile ?? session.rows[0]?.migration_profile ?? "";
  if (!dbName) {
    throw new FlavorIdentityError("current_database() returned empty");
  }
  const verified = await assertFlavorForMigrate({
    ...ctx.flavorSignals,
    dbName,
    dbProfile,
    required: true,
  });
  if (!shouldInjectCommercialGuards(verified, dbProfile)) {
    throw new FlavorIdentityError(
      `commercial manual apply refused for flavor=${verified.status === "ok" ? verified.flavor : "skipped"} profile=${JSON.stringify(dbProfile)}`,
    );
  }

  const isTestDb = Boolean(liveDbName && TEST_DB_NAME_RE.test(liveDbName));
  if (!isTestDb) {
    // OCV5-1453: this bridge artifact is intentionally incapable of retiring
    // the predecessor's indexes. A separate protected release must own Contract.
    if (ctx.version === "20261215095530_desktop_fleet_contract") {
      throw new MigrationIntegrityError("desktop fleet Contract requires the post-bridge release");
    }
    if (opts.testCatalogMode !== undefined) {
      throw new FlavorIdentityError(
        `testCatalogMode=${opts.testCatalogMode} is forbidden against non-test database \`${liveDbName ?? ""}\``,
      );
    }
    if (opts.dir !== undefined && ctx.realDir !== (await realpath(ctx.artifactMigrationsDir))) {
      throw new FlavorIdentityError(
        `refusing out-of-artifact migrations dir ${ctx.realDir} (expected ${ctx.artifactMigrationsDir})`,
      );
    }
  }

  await assertCatalogValid(ctx.files, {
    explicitFreezeVersions: opts.legacyFreezeVersions,
    testCatalogMode: opts.testCatalogMode,
    managedProduction: !opts.testCatalogMode,
  });
  await verifyEffectiveOwnerRole(client, ctx.ownerRole);
}

async function bootstrapSchemaMigrationsWithOwner(
  client: PoolClient,
  ownerRole: string,
): Promise<boolean> {
  const existsRes = await client.query<{ exists: boolean }>(SCHEMA_MIGRATIONS_EXISTS_SQL);
  const needsBootstrap = existsRes.rows[0]?.exists !== true;
  if (!needsBootstrap) return false;
  await client.query("BEGIN");
  try {
    await client.query(`SET LOCAL ROLE ${quotePgIdent(ownerRole)}`);
    await client.query(SCHEMA_MIGRATIONS_DDL);
    await client.query("COMMIT");
  } catch (bootErr) {
    await safeRollback(client);
    throw bootErr;
  }
  return true;
}

async function runCommercialManualDryRun(
  client: PoolClient,
  opts: CommercialManualApplyOptions,
  ctx: Awaited<ReturnType<typeof prepareCommercialManualApplyContext>>,
): Promise<CommercialManualApplyResult> {
  const existsRes = await client.query<{ exists: boolean }>(SCHEMA_MIGRATIONS_EXISTS_SQL);
  const tableExists = existsRes.rows[0]?.exists === true;
  const alreadyApplied = tableExists
    ? new Set(
        (await client.query<{ version: string }>("SELECT version FROM schema_migrations")).rows.map(
          (r) => r.version,
        ),
      )
    : new Set<string>();

  if (alreadyApplied.has(ctx.version)) {
    if (opts.failIfApplied) {
      throw new MigrationIntegrityError(`migration ${ctx.version} is already applied`);
    }
    return {
      version: ctx.version,
      status: "already-applied",
      needsBootstrap: !tableExists,
      ownerRole: ctx.ownerRole,
      directives: ctx.directives,
      grantedTables: [],
      grantedSequences: [],
    };
  }

  verifyManualApplyOrder(ctx.files, alreadyApplied, ctx.version);
  const depViolations = verifyOrderDependencies(
    [{ version: ctx.version, sql: ctx.sql }],
    alreadyApplied,
  );
  if (depViolations.length > 0) {
    throw new MigrationIntegrityError(
      `order-dependency violation(s) for manual apply ${ctx.version}:\n  - ${depViolations.join("\n  - ")}`,
    );
  }
  return {
    version: ctx.version,
    status: "dry-run",
    needsBootstrap: !tableExists,
    ownerRole: ctx.ownerRole,
    directives: ctx.directives,
    grantedTables: [],
    grantedSequences: [],
  };
}

export async function applyCommercialManualMigration(
  opts: CommercialManualApplyOptions,
): Promise<CommercialManualApplyResult> {
  const ctx = await prepareCommercialManualApplyContext(opts);
  const pool = getPool();
  const client = await pool.connect();
  let unlockError: unknown;
  let dirtyConnectionError: unknown;
  try {
    await verifyManualApplySessionAndCatalog(client, opts, ctx);
    if (opts.dryRun) {
      return await runCommercialManualDryRun(client, opts, ctx);
    }

    await client.query("SELECT pg_advisory_lock($1)", [MIGRATE_ADVISORY_LOCK_ID]);
    try {
      const needsBootstrap = await bootstrapSchemaMigrationsWithOwner(client, ctx.ownerRole);
      const appliedRows = await client.query<{ version: string }>(
        "SELECT version FROM schema_migrations",
      );
      const alreadyApplied = new Set(appliedRows.rows.map((r) => r.version));

      if (alreadyApplied.has(ctx.version)) {
        if (opts.failIfApplied) {
          throw new MigrationIntegrityError(`migration ${ctx.version} is already applied`);
        }
        return {
          version: ctx.version,
          status: "already-applied",
          needsBootstrap: false,
          ownerRole: ctx.ownerRole,
          directives: ctx.directives,
          grantedTables: [],
          grantedSequences: [],
        };
      }

      verifyManualApplyOrder(ctx.files, alreadyApplied, ctx.version);
      const depViolations = verifyOrderDependencies(
        [{ version: ctx.version, sql: ctx.sql }],
        alreadyApplied,
      );
      if (depViolations.length > 0) {
        throw new MigrationIntegrityError(
          `order-dependency violation(s) for manual apply ${ctx.version}:\n  - ${depViolations.join("\n  - ")}`,
        );
      }

      const appliedGrants = await applySingleMigration(client, {
        version: ctx.version,
        sql: ctx.sql,
        commercialGuards: true,
        ownerRole: ctx.ownerRole,
        onConnectionDirty: (err) => {
          if (dirtyConnectionError === undefined) dirtyConnectionError = err;
        },
      });
      return {
        version: ctx.version,
        status: "applied",
        needsBootstrap,
        ownerRole: ctx.ownerRole,
        directives: ctx.directives,
        grantedTables: appliedGrants.grantedTables,
        grantedSequences: appliedGrants.grantedSequences,
      };
    } finally {
      try {
        await client.query("SELECT pg_advisory_unlock($1)", [MIGRATE_ADVISORY_LOCK_ID]);
      } catch (err) {
        unlockError = err;
        // eslint-disable-next-line no-console
        console.error(
          `[commercial/migrate] advisory_unlock failed (ignored to preserve original error): ${formatMigrationFailureForLog(err)}`,
        );
      }
    }
  } finally {
    const destroyErr = dirtyConnectionError ?? unlockError;
    if (destroyErr !== undefined) {
      client.release(destroyErr instanceof Error ? destroyErr : new Error(String(destroyErr)));
    } else {
      client.release();
    }
  }
}

async function runMigrationsInner(
  client: PoolClient,
  dir: string,
  opts: MigrationsOptions,
  commercialGuards: boolean,
  hasManagedIdentity: boolean,
  liveDbName: string,
  onConnectionDirty: (err: unknown) => void,
): Promise<MigrationResult> {
  const files = await listMigrations(dir);
  const isDefaultDir = path.resolve(dir) === path.resolve(defaultMigrationsDir());
  const isTestDb = TEST_DB_NAME_RE.test(liveDbName);
  // F4: 正式/有 manifest 或默认目录永远执行双向精确冻结校验;
  // 仅在无 manifest 的 _test 库自定义临时目录上(历史子集或合成夹具)放宽缺项检查,仍始终加载冻结清单。
  let effectiveTestCatalogMode = opts.testCatalogMode;
  if (!hasManagedIdentity && isTestDb && !isDefaultDir && effectiveTestCatalogMode === undefined) {
    effectiveTestCatalogMode =
      opts.legacyFreezeVersions !== undefined ? "legacy-subset" : "synthetic";
  }
  const managedProduction =
    (hasManagedIdentity || isDefaultDir || !isTestDb) && effectiveTestCatalogMode === undefined;

  await assertCatalogValid(files, {
    explicitFreezeVersions: opts.legacyFreezeVersions,
    testCatalogMode: effectiveTestCatalogMode,
    managedProduction,
  });

  const appliedRows = await client.query<{ version: string }>(
    "SELECT version FROM schema_migrations",
  );
  const alreadyApplied = new Set(appliedRows.rows.map((r) => r.version));

  verifyIntegrity(files, alreadyApplied);
  await assertOrderDependencies(files, alreadyApplied, dir);

  const applied: string[] = [];
  const skipped: string[] = [];

  for (const { version, file } of files) {
    if (alreadyApplied.has(version)) {
      skipped.push(version);
      continue;
    }

    const sql = await readFile(path.join(dir, file), "utf8");
    await applySingleMigration(client, {
      version,
      sql,
      commercialGuards,
      ownerRole: opts.ownerRole,
      onConnectionDirty,
    });

    applied.push(version);
    opts.onApply?.(version);
  }

  return { applied, skipped };
}

// ─────────────────────────────────────────────────────────────────────────
// CLI 入口:`tsx packages/commercial/src/db/migrate.ts` 或 `npm run migrate:commercial`
// ─────────────────────────────────────────────────────────────────────────

function isCliEntry(): boolean {
  const thisFile = fileURLToPath(import.meta.url);
  return process.argv[1] === thisFile;
}

async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const allowUnmanagedTest = argv.includes("--allow-unmanaged-test");
  if (allowUnmanagedTest) {
    const inTestEnv =
      process.env.NODE_ENV === "test" || Boolean(process.env.TEST_DATABASE_URL);
    if (!inTestEnv) {
      throw new FlavorIdentityError(
        "--allow-unmanaged-test is only permitted when NODE_ENV=test or TEST_DATABASE_URL is set",
      );
    }
  }
  // eslint-disable-next-line no-console
  console.log("[commercial/migrate] starting...");
  const r = await runMigrations({
    // B2/F2: 生产 CLI 默认强制有效 flavor.manifest.json;即使带 --allow-unmanaged-test,
    // 仍强制要求连接实查 current_database() 匹配 /_test$/,非测试库无条件拒绝。
    requireManagedIdentity: !allowUnmanagedTest,
    allowUnmanagedForTest: allowUnmanagedTest,
    // eslint-disable-next-line no-console
    onApply: (v) => console.log(`[commercial/migrate] applied ${v}`),
  });
  // eslint-disable-next-line no-console
  console.log(
    `[commercial/migrate] done. applied=${r.applied.length} skipped=${r.skipped.length}`,
  );
}

if (isCliEntry()) {
  main()
    .then(async () => {
      const { closePool } = await import("./index.js");
      await closePool();
      process.exit(0);
    })
    .catch(async (err) => {
      // eslint-disable-next-line no-console
      console.error(`[commercial/migrate] failed: ${formatMigrationFailureForLog(err)}`);
      try {
        const { closePool } = await import("./index.js");
        await closePool();
      } catch { /* ignore */ }
      process.exit(1);
    });
}

export { formatMigrationFailureForLog } from "./migrationErrorFormat.js";
