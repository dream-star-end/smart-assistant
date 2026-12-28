import {
  type SqlQueryExecutor,
  READ_SESSION_ROLE_SQL,
  quotePgIdent,
  APP_ROLE_EXISTS_SQL,
  type SqlQueryResult,
  type MigrationDirectives,
  type ExplicitMigrationTimeouts,
  buildScopedAppGrantStatements,
  buildCommercialTimeoutStatements,
  buildExplicitTimeoutStatements,
  READ_SESSION_TIMEOUTS_SQL,
  splitSqlStatements,
  SET_SESSION_GUC_SQL,
  stripOuterTransactionBlockForLegacy,
  validateOwnerRole,
  parseMigrationDirectives,
  parseExplicitTimeoutDirectives,
  assertNoExplicitTransactionControl,
} from "./migrateDirectives.js";
import { formatMigrationFailureForLog, attachMigrationFailureContext } from "./migrationErrorFormat.js";
import type { PoolClient } from "pg";
import { FlavorIdentityError } from "../flavor/identityPolicy.js";
import { isTimestampMigrationVersion } from "./migrationOrder.js";

export async function safeRollback(client: SqlQueryExecutor): Promise<void> {
  try {
    await client.query("ROLLBACK");
  } catch (rollbackErr) {
    console.error(
      `[commercial/migrate] rollback failed (ignored to preserve original error): ${formatMigrationFailureForLog(rollbackErr)}`,
    );
  }
}

export async function verifyEffectiveOwnerRole(
  client: PoolClient,
  ownerRole: string,
): Promise<void> {
  const roleRes = await client.query<{ current_user: string; session_user: string }>(
    READ_SESSION_ROLE_SQL,
  );
  const currentUser = roleRes.rows[0]?.current_user;
  if (!currentUser) {
    throw new FlavorIdentityError("SELECT current_user returned empty");
  }
  if (currentUser === ownerRole) return;

  // 在只读短事务中实测 SET LOCAL ROLE 是否被允许且生效,随后 ROLLBACK(零写库)
  await client.query("BEGIN");
  try {
    await client.query(`SET LOCAL ROLE ${quotePgIdent(ownerRole)}`);
    const effRes = await client.query<{ current_user: string }>(
      "SELECT current_user AS current_user",
    );
    const effective = effRes.rows[0]?.current_user;
    if (effective !== ownerRole) {
      throw new FlavorIdentityError(
        `effective owner role verification failed: expected ${ownerRole}, got ${effective ?? "<empty>"}`,
      );
    }
  } finally {
    await safeRollback(client);
  }
}

async function appRoleExists(client: SqlQueryExecutor): Promise<boolean> {
  const res = (await client.query<{ exists: boolean }>(
    APP_ROLE_EXISTS_SQL,
  )) as SqlQueryResult<{ exists: boolean }> | undefined;
  return res?.rows?.[0]?.exists === true;
}

/**
 * F1: 仅对迁移文件头显式声明的 `-- app-grant-table:` / `-- app-grant-sequence:` 执行幂等 GRANT。
 * 未声明时零隐式授权(0 查询、0 额外锁竞争、既有表/并发建表/只读表 ACL 100% 不动);
 * 非事务重试时按同一声明集合幂等收敛(0 漏授)。
 */
async function applyDeclaredAppGrants(
  client: SqlQueryExecutor,
  directives: Pick<MigrationDirectives, "appGrantTables" | "appGrantSequences">,
): Promise<{ grantedTables: string[]; grantedSequences: string[] }> {
  if (directives.appGrantTables.length === 0 && directives.appGrantSequences.length === 0) {
    return { grantedTables: [], grantedSequences: [] };
  }
  const hasAppRole = await appRoleExists(client);
  if (!hasAppRole) {
    return { grantedTables: [], grantedSequences: [] };
  }
  const stmts = buildScopedAppGrantStatements({
    tables: directives.appGrantTables,
    sequences: directives.appGrantSequences,
  });
  for (const stmt of stmts) {
    // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- Declared table/sequence grants execute in declaration order on the owner connection.
    await client.query(stmt);
  }
  return {
    grantedTables: [...directives.appGrantTables],
    grantedSequences: [...directives.appGrantSequences],
  };
}

export interface ApplySingleMigrationResult {
  grantedTables: string[];
  grantedSequences: string[];
}

/**
 * 执行单支迁移(供 `runMigrationsInner`、`applyCommercialManualMigration` 与无 DB 单测共用)。
 *
 * - 商业版 (`commercialGuards=true`):
 *   - 事务迁移:`BEGIN` → 可选 `SET LOCAL ROLE <ownerRole>` → `SET LOCAL lock_timeout` /
 *     `SET LOCAL statement_timeout` → 执行 SQL → (若为 `20\d{12}_*` 且显式声明了 `-- app-grant-*`)
 *     对声明的非受限业务表/序列幂等授 `openclaude_app` → 写 `schema_migrations` → `COMMIT`。
 *   - `-- no-transaction`:先读取并保存原会话 `lock_timeout`/`statement_timeout` 与原有效角色(`current_user`/`session_user`,W-B)
 *     → 设置会话级超时与可选 `SET ROLE <ownerRole>` → 逐条裸执行 DDL → 把显式声明对象授权与 `schema_migrations`
 *     记账放入带本次限时的短事务(`BEGIN; [SET LOCAL ROLE]; SET LOCAL ...; GRANT ...; INSERT ...; COMMIT;`) →
 *     在 `finally` 恢复原会话超时与原有效角色;若恢复失败则通过 `onConnectionDirty` 强制销毁连接,绝不归还连接池。
 * - `commercialGuards=false`(selfhost / `v5-selfhost` / 测试无 manifest):自动跳过商业超时与授权注入。
 */
async function readCurrentSessionRole(
  client: SqlQueryExecutor,
  ownerRole: string | undefined,
): Promise<{ prevRole?: string; sessionUser?: string }> {
  if (!ownerRole) return {};
  const roleRes = (await client.query<{ current_user: string; session_user: string }>(
    READ_SESSION_ROLE_SQL,
  )) as SqlQueryResult<{ current_user: string; session_user: string }> | undefined;
  return {
    prevRole: roleRes?.rows?.[0]?.current_user,
    sessionUser: roleRes?.rows?.[0]?.session_user,
  };
}

function buildRestoreRoleSql(prevRole: string | undefined, sessionUser: string | undefined): string {
  return prevRole && prevRole !== sessionUser ? `SET ROLE ${quotePgIdent(prevRole)}` : "RESET ROLE";
}

async function runRestoreSteps(
  steps: ReadonlyArray<() => Promise<unknown>>,
  onConnectionDirty?: (err: unknown) => void,
): Promise<unknown> {
  let firstError: unknown;
  for (const step of steps) {
    try {
      await step();
    } catch (err) {
      if (firstError === undefined) firstError = err;
      onConnectionDirty?.(err);
    }
  }
  return firstError;
}

async function executeNonTransactionalSql(
  client: SqlQueryExecutor,
  version: string,
  sql: string,
): Promise<void> {
  const stmts = splitSqlStatements(sql);
  for (let idx = 0; idx < stmts.length; idx += 1) {
    try {
      // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- Nontransactional DDL (e.g. CREATE INDEX CONCURRENTLY) requires separate ordered PG requests.
      await client.query(stmts[idx]!);
    } catch (stmtErr) {
      attachMigrationFailureContext(stmtErr, {
        version,
        step: `${idx + 1}/${stmts.length}`,
      });
      throw stmtErr;
    }
  }
}

async function setMigrationTimeouts(client: SqlQueryExecutor, statements: readonly string[]): Promise<void> {
  for (const stmt of statements) {
    // sast-ignore: SEC-SAST-UNBOUNDED-LOOP-AWAIT -- Only lock_timeout and statement_timeout, set in order on the same connection.
    await client.query(stmt);
  }
}

async function commitNoTxPostflightGrantsAndLedger(
  client: SqlQueryExecutor,
  version: string,
  directives: MigrationDirectives,
  ownerRole: string | undefined,
  shouldApplyDeclaredGrants: boolean,
): Promise<ApplySingleMigrationResult> {
  let granted: ApplySingleMigrationResult = { grantedTables: [], grantedSequences: [] };
  await client.query("BEGIN");
  try {
    if (ownerRole) {
      await client.query(`SET LOCAL ROLE ${quotePgIdent(ownerRole)}`);
    }
    await setMigrationTimeouts(client, buildCommercialTimeoutStatements(directives, "local"));
    if (shouldApplyDeclaredGrants) {
      granted = await applyDeclaredAppGrants(client, directives);
    }
    await client.query("INSERT INTO schema_migrations(version) VALUES ($1)", [version]);
    await client.query("COMMIT");
    return granted;
  } catch (txErr) {
    await safeRollback(client);
    throw txErr;
  }
}

async function applyNoTransactionCommercialMigration(
  client: SqlQueryExecutor,
  params: {
    version: string;
    sql: string;
    directives: MigrationDirectives;
    ownerRole?: string;
    shouldApplyDeclaredGrants: boolean;
    onConnectionDirty?: (err: unknown) => void;
  },
): Promise<ApplySingleMigrationResult> {
  const { version, sql, directives, ownerRole, shouldApplyDeclaredGrants, onConnectionDirty } =
    params;
  const prevRes = (await client.query<{ lock_timeout: string; statement_timeout: string }>(
    READ_SESSION_TIMEOUTS_SQL,
  )) as SqlQueryResult<{ lock_timeout: string; statement_timeout: string }> | undefined;
  const prevLockTimeout = prevRes?.rows?.[0]?.lock_timeout ?? "0";
  const prevStatementTimeout = prevRes?.rows?.[0]?.statement_timeout ?? "0";
  const { prevRole, sessionUser } = await readCurrentSessionRole(client, ownerRole);
  let roleChanged = false;
  let restoreError: unknown;
  let granted: ApplySingleMigrationResult = { grantedTables: [], grantedSequences: [] };

  try {
    await setMigrationTimeouts(client, buildCommercialTimeoutStatements(directives, "session"));
    if (ownerRole && prevRole !== ownerRole) {
      await client.query(`SET ROLE ${quotePgIdent(ownerRole)}`);
      roleChanged = true;
    }
    await executeNonTransactionalSql(client, version, sql);
    try {
      granted = await commitNoTxPostflightGrantsAndLedger(
        client,
        version,
        directives,
        ownerRole,
        shouldApplyDeclaredGrants,
      );
    } catch (ledgerErr) {
      attachMigrationFailureContext(ledgerErr, { version, step: "postflight-ledger" });
      throw ledgerErr;
    }
  } finally {
    const restoreSteps: Array<() => Promise<unknown>> = [
      () => client.query(SET_SESSION_GUC_SQL, ["lock_timeout", prevLockTimeout]),
      () => client.query(SET_SESSION_GUC_SQL, ["statement_timeout", prevStatementTimeout]),
    ];
    if (roleChanged) {
      const restoreRoleSql = buildRestoreRoleSql(prevRole, sessionUser);
      restoreSteps.push(() => client.query(restoreRoleSql));
    }
    restoreError = await runRestoreSteps(restoreSteps, onConnectionDirty);
  }
  if (restoreError !== undefined) throw restoreError;
  return granted;
}

async function applyNoTransactionUnmanagedMigration(
  client: SqlQueryExecutor,
  params: {
    version: string;
    sql: string;
    explicitTimeouts: ExplicitMigrationTimeouts;
    ownerRole?: string;
    onConnectionDirty?: (err: unknown) => void;
  },
): Promise<ApplySingleMigrationResult> {
  const { version, sql, explicitTimeouts, ownerRole, onConnectionDirty } = params;
  const sessionTimeouts = buildExplicitTimeoutStatements(explicitTimeouts, "session");
  let prevLockTimeout: string | undefined;
  let prevStatementTimeout: string | undefined;
  if (sessionTimeouts.length > 0) {
    const prevRes = (await client.query<{ lock_timeout: string; statement_timeout: string }>(
      READ_SESSION_TIMEOUTS_SQL,
    )) as SqlQueryResult<{ lock_timeout: string; statement_timeout: string }> | undefined;
    prevLockTimeout = prevRes?.rows?.[0]?.lock_timeout ?? "0";
    prevStatementTimeout = prevRes?.rows?.[0]?.statement_timeout ?? "0";
  }
  const { prevRole, sessionUser } = await readCurrentSessionRole(client, ownerRole);
  let roleChanged = false;
  let restoreError: unknown;
  try {
    if (sessionTimeouts.length > 0) {
      await setMigrationTimeouts(client, sessionTimeouts);
    }
    if (ownerRole && prevRole !== ownerRole) {
      await client.query(`SET ROLE ${quotePgIdent(ownerRole)}`);
      roleChanged = true;
    }
    await executeNonTransactionalSql(client, version, sql);
    try {
      await client.query("INSERT INTO schema_migrations(version) VALUES ($1)", [version]);
    } catch (ledgerErr) {
      attachMigrationFailureContext(ledgerErr, { version, step: "postflight-ledger" });
      throw ledgerErr;
    }
  } finally {
    const restoreSteps: Array<() => Promise<unknown>> = [];
    if (explicitTimeouts.lockTimeout !== undefined && prevLockTimeout !== undefined) {
      restoreSteps.push(() => client.query(SET_SESSION_GUC_SQL, ["lock_timeout", prevLockTimeout!]));
    }
    if (explicitTimeouts.statementTimeout !== undefined && prevStatementTimeout !== undefined) {
      restoreSteps.push(() =>
        client.query(SET_SESSION_GUC_SQL, ["statement_timeout", prevStatementTimeout!]),
      );
    }
    if (roleChanged) {
      const restoreRoleSql = buildRestoreRoleSql(prevRole, sessionUser);
      restoreSteps.push(() => client.query(restoreRoleSql));
    }
    if (restoreSteps.length > 0) {
      restoreError = await runRestoreSteps(restoreSteps, onConnectionDirty);
    }
  }
  if (restoreError !== undefined) throw restoreError;
  return { grantedTables: [], grantedSequences: [] };
}

async function applyTransactionalMigration(
  client: SqlQueryExecutor,
  params: {
    version: string;
    sql: string;
    directives: MigrationDirectives;
    explicitTimeouts: ExplicitMigrationTimeouts;
    commercialGuards: boolean;
    isTimestamp: boolean;
    ownerRole?: string;
    shouldApplyDeclaredGrants: boolean;
  },
): Promise<ApplySingleMigrationResult> {
  const { version, sql, directives, explicitTimeouts, commercialGuards, isTimestamp, ownerRole } =
    params;
  const localTimeouts = commercialGuards
    ? buildCommercialTimeoutStatements(directives, "local")
    : buildExplicitTimeoutStatements(explicitTimeouts, "local");
  const executableSql = isTimestamp ? sql : stripOuterTransactionBlockForLegacy(sql);
  let granted: ApplySingleMigrationResult = { grantedTables: [], grantedSequences: [] };

  await client.query("BEGIN");
  try {
    if (ownerRole) {
      await client.query(`SET LOCAL ROLE ${quotePgIdent(ownerRole)}`);
    }
    await setMigrationTimeouts(client, localTimeouts);
    await client.query(executableSql);
    if (params.shouldApplyDeclaredGrants) {
      granted = await applyDeclaredAppGrants(client, directives);
    }
    await client.query("INSERT INTO schema_migrations(version) VALUES ($1)", [version]);
    await client.query("COMMIT");
  } catch (err) {
    attachMigrationFailureContext(err, { version, step: "tx-body" });
    await safeRollback(client);
    throw err;
  }
  return granted;
}

export async function applySingleMigration(
  client: SqlQueryExecutor,
  params: {
    version: string;
    sql: string;
    commercialGuards: boolean;
    ownerRole?: string;
    onConnectionDirty?: (err: unknown) => void;
  },
): Promise<ApplySingleMigrationResult> {
  const { version, sql, commercialGuards, onConnectionDirty } = params;
  const ownerRole = validateOwnerRole(params.ownerRole);
  const directives = parseMigrationDirectives(sql);
  const explicitTimeouts = commercialGuards ? {} : parseExplicitTimeoutDirectives(sql);
  const isTimestamp = isTimestampMigrationVersion(version);
  const shouldApplyDeclaredGrants =
    commercialGuards &&
    isTimestamp &&
    !directives.skipAutoAppGrant &&
    (directives.appGrantTables.length > 0 || directives.appGrantSequences.length > 0);

  if (!directives.noTransaction && isTimestamp) {
    assertNoExplicitTransactionControl(sql, version);
  }
  if (directives.noTransaction) {
    return commercialGuards
      ? await applyNoTransactionCommercialMigration(client, {
          version,
          sql,
          directives,
          ownerRole,
          shouldApplyDeclaredGrants,
          onConnectionDirty,
        })
      : await applyNoTransactionUnmanagedMigration(client, {
          version,
          sql,
          explicitTimeouts,
          ownerRole,
          onConnectionDirty,
        });
  }
  return await applyTransactionalMigration(client, {
    version,
    sql,
    directives,
    explicitTimeouts,
    commercialGuards,
    isTimestamp,
    ownerRole,
    shouldApplyDeclaredGrants,
  });
}
