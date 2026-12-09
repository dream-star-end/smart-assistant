import { lstat, readdir, readFile, realpath } from "node:fs/promises";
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
import {
  attachMigrationFailureContext,
  formatMigrationFailureForLog,
} from "./migrationErrorFormat.js";
import {
  MIGRATION_VERSION_RE,
  isTimestampMigrationVersion,
  parseLegacyFreezeManifest,
  validateMigrationCatalog,
  verifyOrderDependencies,
} from "./migrationOrder.js";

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

export type TestCatalogMode = "legacy-subset" | "synthetic";

export interface MigrationsOptions {
  /**
   * 迁移文件目录。默认指向 packages/commercial/src/db/migrations/
   * (相对于 migrate.ts 自己位置,而非 cwd)。
   */
  dir?: string;
  /**
   * 可选:每应用一个迁移的回调(用于日志/测试观察)。
   */
  onApply?: (version: string) => void;
  /**
   * Flavor identity signals for tests. Production reads the artifact
   * manifest + process env. Guard runs before any DDL.
   */
  flavor?: FlavorSignals;
  /**
   * 强制要求有效的 flavor.manifest.json 身份证明(生产 CLI 与受控人工入口默认开启)。
   * 为 true 时,无 manifest 一律 fail-closed 拒跑任何 DDL。
   */
  requireManagedIdentity?: boolean;
  /**
   * 仅限测试显式放行无 manifest 的 `_test` 数据库(必须同时通过实查 `current_database()` 匹配 `/_test$/`)。
   */
  allowUnmanagedForTest?: boolean;
  /**
   * 显式传入冻结的 4 位历史迁移集合(B3/F4)。生产与正式入口始终加载
   * `scripts/migration-legacy-freeze.json` 并做双向集合一致性校验。
   */
  legacyFreezeVersions?: ReadonlySet<string>;
  /**
   * 仅测试可用的目录回放策略(F4,禁止用于非 `_test` 库):
   * - `"legacy-subset"`: 历史子集目录回放(仍用冻结清单拒新 4 位号并识别既有合法重号,不要求 330 全齐)
   * - `"synthetic"`: 临时目录合成测试夹具(仍强验文件名正则与 14 位时间戳前缀唯一)
   */
  testCatalogMode?: TestCatalogMode;
  /**
   * 可选:在执行迁移前通过 `SET [LOCAL] ROLE <ownerRole>` 切换对象 owner(例如
   * 生产手工以 postgres 连库但要求新表/序列归属 `openclaude`)。
   */
  ownerRole?: string;
}

export interface MigrationResult {
  /** 本次新应用的 version 列表(按应用顺序)。 */
  applied: string[];
  /** 本次跳过的(已在 schema_migrations 中)version 列表。 */
  skipped: string[];
}

/** 内部:默认迁移目录。 */
function defaultMigrationsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.join(here, "migrations");
}

/**
 * 把一段 SQL 按顶层分号切成独立语句。识别行注释、块注释、单双引号、
 * dollar-quote (`$$` / `$tag$`),不会切开 DO $$ ... END $$ 块内部的分号。
 *
 * 给 `-- no-transaction` 迁移用:CREATE/DROP INDEX CONCURRENTLY 必须是独立
 * simple-query 语句,不能和 preflight DO 块同进 node-pg 一次 query() 的隐式事务。
 */
export function splitSqlStatements(sql: string): string[] {
  const out: string[] = [];
  let buf = "";
  let i = 0;
  let dollar: string | null = null;
  let quote: "'" | '"' | null = null;
  let lineComment = false;
  let blockComment = false;
  const n = sql.length;

  const flush = (): void => {
    const stmt = buf.trim();
    buf = "";
    if (stmt.length === 0) return;
    const stripped = stmt
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^[ \t]*--[^\n]*$/gm, "")
      .trim();
    if (stripped.length === 0) return;
    out.push(stmt);
  };

  while (i < n) {
    const ch = sql[i]!;
    const nxt = i + 1 < n ? sql[i + 1]! : "";

    if (lineComment) {
      buf += ch;
      if (ch === "\n") lineComment = false;
      i++;
      continue;
    }
    if (blockComment) {
      buf += ch;
      if (ch === "*" && nxt === "/") {
        buf += nxt;
        i += 2;
        blockComment = false;
        continue;
      }
      i++;
      continue;
    }
    if (quote !== null) {
      buf += ch;
      if (quote === "'" && ch === "'" && nxt === "'") {
        buf += nxt;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (dollar !== null) {
      if (sql.startsWith(dollar, i)) {
        buf += dollar;
        i += dollar.length;
        dollar = null;
        continue;
      }
      buf += ch;
      i++;
      continue;
    }

    if (ch === "-" && nxt === "-") {
      lineComment = true;
      buf += ch;
      i++;
      continue;
    }
    if (ch === "/" && nxt === "*") {
      blockComment = true;
      buf += ch;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      buf += ch;
      i++;
      continue;
    }
    if (ch === "$") {
      const rest = sql.slice(i);
      const tagged = /^\$[A-Za-z_][A-Za-z0-9_]*\$/.exec(rest);
      const tag = tagged ? tagged[0] : rest.startsWith("$$") ? "$$" : null;
      if (tag) {
        dollar = tag;
        buf += tag;
        i += tag.length;
        continue;
      }
    }
    if (ch === ";") {
      flush();
      i++;
      continue;
    }
    buf += ch;
    i++;
  }
  flush();
  return out;
}

/**
 * 扫描目录,返回按文件名排序的 `{version, file}` 列表。
 * 只接受 `*.sql`,其他文件忽略(README / .bak / 隐藏文件等)。
 */
async function listMigrations(
  dir: string,
): Promise<Array<{ version: string; file: string }>> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return [];
    throw err;
  }
  return entries
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((file) => ({
      version: file.slice(0, -".sql".length),
      file,
    }));
}

/**
 * 执行迁移。
 *
 * 整个过程串行,加 transaction advisory lock 防止并发。
 * 失败时抛出原错误,调用方(CLI)应 log 并 `process.exit(1)`。
 */
export const DEFAULT_COMMERCIAL_LOCK_TIMEOUT = "3s";
export const DEFAULT_COMMERCIAL_STATEMENT_TIMEOUT = "60s";

/**
 * 商业版迁移超时白名单正则(防 SQL 注入与禁用超时)。
 * 仅允许正整数 + PostgreSQL 显式时间单位(`ms`/`s`/`min`/`h`)。
 */
export const MIGRATION_TIMEOUT_VALUE_RE = /^[1-9]\d{0,5}(?:ms|s|min|h)$/;

/** 合法 PG 角色/对象标识符白名单(用于受控手工迁移 `SET [LOCAL] ROLE` 与显式 `-- app-grant-*` 声明)。 */
export const PG_ROLE_IDENT_RE = /^[a-z_][a-z0-9_]{0,62}$/;
export const PG_OBJECT_IDENT_RE = /^[a-z_][a-z0-9_]{0,62}$/;

/** 无 manifest 测试例外必须同时满足本条连接实查 `current_database()` 匹配此约束(F2)。 */
export const TEST_DB_NAME_RE = /_test$/;

/**
 * 0144 模型权威角色隔离受限表/对象集合(B1/F1):
 * 显式声明授权也绝对禁止触碰任何受限权威表或以其为前缀的序列/派生对象,
 * 确保 `deploy-v5.sh` 的 `openclaude_app` 角色隔离门永不被破坏。
 */
export const RESTRICTED_AUTHORITY_TABLES: ReadonlySet<string> = new Set([
  "model_catalog",
  "model_aliases",
  "model_security_epoch",
  "model_runtime_requirements",
  "model_authority_deploy_state",
]);

const RESTRICTED_AUTHORITY_PREFIXES = [
  "model_authority_",
  "model_catalog_",
  "model_aliases_",
  "model_security_epoch_",
  "model_runtime_requirements_",
] as const;

export function isRestrictedAuthorityObject(relname: string): boolean {
  if (RESTRICTED_AUTHORITY_TABLES.has(relname)) return true;
  return RESTRICTED_AUTHORITY_PREFIXES.some((prefix) => relname.startsWith(prefix));
}

export function quotePgIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

export const APP_ROLE_EXISTS_SQL =
  "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'openclaude_app') AS exists";

export const SCHEMA_MIGRATIONS_EXISTS_SQL =
  "SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists";

export const READ_SESSION_ROLE_SQL =
  "SELECT current_user AS current_user, session_user AS session_user";

export const READ_SESSION_TIMEOUTS_SQL =
  "SELECT current_setting('lock_timeout') AS lock_timeout, " +
  "current_setting('statement_timeout') AS statement_timeout";

export const SET_SESSION_GUC_SQL = "SELECT set_config($1, $2, false)";

/**
 * F1: 仅为迁移文件头显式声明的非受限业务表/序列构造幂等 `GRANT` 语句。
 * 废除 `pg_class` 前后快照差集(根治并发建表多授、只读表误扩权与非事务重试漏授)。
 */
export function buildScopedAppGrantStatements(declared: {
  tables: ReadonlyArray<string>;
  sequences: ReadonlyArray<string>;
}): string[] {
  const stmts: string[] = [];
  for (const table of declared.tables) {
    if (!PG_OBJECT_IDENT_RE.test(table)) {
      throw new MigrationDirectiveError(`invalid app-grant-table identifier \`${table}\``);
    }
    if (isRestrictedAuthorityObject(table)) {
      throw new MigrationDirectiveError(
        `refusing app-grant-table on restricted authority object \`${table}\``,
      );
    }
    stmts.push(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.${quotePgIdent(table)} TO openclaude_app`,
    );
  }
  for (const seq of declared.sequences) {
    if (!PG_OBJECT_IDENT_RE.test(seq)) {
      throw new MigrationDirectiveError(`invalid app-grant-sequence identifier \`${seq}\``);
    }
    if (isRestrictedAuthorityObject(seq)) {
      throw new MigrationDirectiveError(
        `refusing app-grant-sequence on restricted authority object \`${seq}\``,
      );
    }
    stmts.push(`GRANT USAGE, SELECT ON SEQUENCE public.${quotePgIdent(seq)} TO openclaude_app`);
  }
  return stmts;
}

/**
 * 剥离单条顶层 SQL 语句头部的所有空白、行注释(`-- ...`)与块注释(`/* ... *\/`)。
 * 结合 `splitSqlStatements`(已跳过字符串字面量与 `$tag$...$tag$` 函数/DO 块),
 * 可准确提取 PG 顶层语句关键字(F6)。
 */
export function stripLeadingSqlComments(stmt: string): string {
  let s = stmt;
  for (;;) {
    const trimmed = s.trimStart();
    if (trimmed.startsWith("--")) {
      const nl = trimmed.indexOf("\n");
      if (nl === -1) return "";
      s = trimmed.slice(nl + 1);
      continue;
    }
    if (trimmed.startsWith("/*")) {
      const end = trimmed.indexOf("*/", 2);
      if (end === -1) return trimmed;
      s = trimmed.slice(end + 2);
      continue;
    }
    return trimmed;
  }
}

/**
 * F6: 识别全部 PostgreSQL 顶层事务控制语句(覆盖 `BEGIN`、`START TRANSACTION`、
 * `COMMIT [WORK|TRANSACTION|AND [NO] CHAIN|PREPARED ...]`、`END [WORK|TRANSACTION|AND [NO] CHAIN]`、
 * `ABORT [WORK|TRANSACTION|AND [NO] CHAIN]`、`PREPARE TRANSACTION` 及除 `ROLLBACK [WORK|TRANSACTION] TO [SAVEPOINT]`
 * 以外的一切 `ROLLBACK` 形式)。`DO $$ BEGIN ... END $$;` 与 `CREATE FUNCTION ... AS $$ BEGIN ... END; $$`
 * 均以 `DO`/`CREATE` 开头,正常放行。
 */
export function isTopLevelTransactionControlStatement(stmt: string): boolean {
  const head = stripLeadingSqlComments(stmt);
  if (!head) return false;
  if (/^ROLLBACK\b/i.test(head)) {
    if (/^ROLLBACK\s+(?:(?:WORK|TRANSACTION)\s+)?TO\b/i.test(head)) {
      return false;
    }
    return true;
  }
  return /^(?:BEGIN|START\s+TRANSACTION|COMMIT|END|ABORT|PREPARE\s+TRANSACTION)\b/i.test(head);
}

const BARE_TX_BEGIN_RE = /^(?:BEGIN|START\s+TRANSACTION)(?:\s+TRANSACTION|\s+WORK)?\s*$/i;
const BARE_TX_COMMIT_RE = /^(?:COMMIT|END)(?:\s+TRANSACTION|\s+WORK)?\s*$/i;

/**
 * 对历史冻结 4 位迁移(如 0042/0055 自带外层 `BEGIN; ... COMMIT;`),在不修改磁盘字节的前提下
 * 于内存剥离外层冗余事务控制,确保 runner 的单一原子事务边界(B1)。
 */
export function stripOuterTransactionBlockForLegacy(sql: string): string {
  const stmts = splitSqlStatements(sql);
  if (stmts.length < 3) return sql;
  const firstHead = stripLeadingSqlComments(stmts[0]!);
  const lastHead = stripLeadingSqlComments(stmts[stmts.length - 1]!);
  if (!BARE_TX_BEGIN_RE.test(firstHead) || !BARE_TX_COMMIT_RE.test(lastHead)) {
    return sql;
  }
  const inner = stmts.slice(1, -1);
  if (inner.some((s) => isTopLevelTransactionControlStatement(s))) {
    return sql;
  }
  return `${inner.join(";\n")};`;
}

/**
 * F6: 14 位时间戳事务迁移禁止在正文夹带任何顶层事务控制语句(含 `BEGIN`/`START TRANSACTION`/
 * `COMMIT`/`END`/`ABORT`/`ROLLBACK`/`PREPARE TRANSACTION`),防止提前结束 runner 事务导致
 * `SET LOCAL` 失效或部分 DDL 逃逸回滚。允许 `ROLLBACK TO [SAVEPOINT]` 与 `DO $$ BEGIN ... END $$;`。
 */
export function assertNoExplicitTransactionControl(sql: string, version: string): void {
  const stmts = splitSqlStatements(sql);
  for (const stmt of stmts) {
    if (isTopLevelTransactionControlStatement(stmt)) {
      const head = stripLeadingSqlComments(stmt).split(/\s+/).slice(0, 3).join(" ");
      throw new MigrationDirectiveError(
        `${version}: transactional timestamp migration must not contain top-level transaction control statement \`${head}\` (use -- no-transaction if required)`,
      );
    }
  }
}

export function defaultLegacyFreezePath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../../../../scripts/migration-legacy-freeze.json");
}

export async function loadDefaultLegacyFreezeVersions(
  freezePath = defaultLegacyFreezePath(),
): Promise<ReadonlySet<string>> {
  const raw = JSON.parse(await readFile(freezePath, "utf8")) as unknown;
  return parseLegacyFreezeManifest(raw, freezePath);
}

async function safeRollback(client: SqlQueryExecutor): Promise<void> {
  try {
    await client.query("ROLLBACK");
  } catch (rollbackErr) {
    console.error(
      `[commercial/migrate] rollback failed (ignored to preserve original error): ${formatMigrationFailureForLog(rollbackErr)}`,
    );
  }
}

const LOCK_TIMEOUT_LINE_RE = /^--\s*lock-timeout\s*:\s*(.*)$/i;
const STATEMENT_TIMEOUT_LINE_RE = /^--\s*statement-timeout\s*:\s*(.*)$/i;
const SKIP_AUTO_APP_GRANT_LINE_RE = /^--\s*skip-auto-app-grant(?:\b|$)/i;
const APP_GRANT_TABLE_LINE_RE = /^--\s*app-grant-table\s*:\s*(.*)$/i;
const APP_GRANT_SEQUENCE_LINE_RE = /^--\s*app-grant-sequence\s*:\s*(.*)$/i;

export interface MigrationDirectives {
  noTransaction: boolean;
  lockTimeout: string;
  statementTimeout: string;
  skipAutoAppGrant: boolean;
  /** F1: 显式声明需授予 `openclaude_app` DML 的表名(空数组 = 0 隐式授权)。 */
  appGrantTables: string[];
  /** F1: 显式声明需授予 `openclaude_app` USAGE/SELECT 的序列名(空数组 = 0 隐式授权)。 */
  appGrantSequences: string[];
}

export interface SqlQueryResult<Row = Record<string, unknown>> {
  rows?: Row[];
}

export interface SqlQueryExecutor {
  query<Row = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<SqlQueryResult<Row> | unknown>;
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

/**
 * 生成商业版超时保护语句(事务内用 `SET LOCAL`,`-- no-transaction` 用会话级 `SET`)。
 * 再次用白名单校验入参,杜绝拼接注入。
 */
export function buildCommercialTimeoutStatements(
  directives: Pick<MigrationDirectives, "lockTimeout" | "statementTimeout">,
  scope: "local" | "session",
): string[] {
  if (!MIGRATION_TIMEOUT_VALUE_RE.test(directives.lockTimeout)) {
    throw new MigrationDirectiveError(
      `invalid lock_timeout value \`${directives.lockTimeout}\` (expected e.g. 3s, 10s, 500ms, 5min)`,
    );
  }
  if (!MIGRATION_TIMEOUT_VALUE_RE.test(directives.statementTimeout)) {
    throw new MigrationDirectiveError(
      `invalid statement_timeout value \`${directives.statementTimeout}\` (expected e.g. 60s, 300s, 5min)`,
    );
  }
  const prefix = scope === "local" ? "SET LOCAL" : "SET";
  return [
    `${prefix} lock_timeout = '${directives.lockTimeout}'`,
    `${prefix} statement_timeout = '${directives.statementTimeout}'`,
  ];
}

/**
 * 解析迁移 SQL 头部注释块中的商业 GUC 与显式授权指令(F1):
 *   - `-- lock-timeout: 10s`
 *   - `-- statement-timeout: 300s`
 *   - `-- app-grant-table: <ident>` (可多行重复,永久拒绝 0144 受限权威表)
 *   - `-- app-grant-sequence: <ident>` (可多行重复,永久拒绝受限权威序列)
 *   - `-- skip-auto-app-grant` (显式声明不自动授权,禁止与 `-- app-grant-*` 混写)
 * 以及全文 `-- no-transaction` 标记。
 * 任何非法值、重复超时、受限对象或语义矛盾一律 fail-closed 抛 `MigrationDirectiveError`。
 */
function parseTimeoutDirectiveValue(
  kind: "lock-timeout" | "statement-timeout",
  raw: string,
  existing: string | undefined,
  lineNo: number,
): string {
  const value = raw.trim();
  if (existing !== undefined) {
    throw new MigrationDirectiveError(`line ${lineNo}: duplicate ${kind} directive`);
  }
  if (!MIGRATION_TIMEOUT_VALUE_RE.test(value)) {
    throw new MigrationDirectiveError(
      `line ${lineNo}: invalid ${kind} \`${value}\` (must match ${MIGRATION_TIMEOUT_VALUE_RE})`,
    );
  }
  return value;
}

function parseAppGrantDirectiveValue(
  kind: "app-grant-table" | "app-grant-sequence",
  raw: string,
  seen: Set<string>,
  lineNo: number,
): string {
  const ident = raw.trim();
  if (!PG_OBJECT_IDENT_RE.test(ident)) {
    throw new MigrationDirectiveError(
      `line ${lineNo}: invalid ${kind} \`${ident}\` (must match ${PG_OBJECT_IDENT_RE})`,
    );
  }
  if (isRestrictedAuthorityObject(ident)) {
    throw new MigrationDirectiveError(
      `line ${lineNo}: ${kind} refuses restricted 0144 model authority object \`${ident}\``,
    );
  }
  if (seen.has(ident)) {
    throw new MigrationDirectiveError(`line ${lineNo}: duplicate ${kind} \`${ident}\``);
  }
  seen.add(ident);
  return ident;
}

export function parseMigrationDirectives(sql: string): MigrationDirectives {
  let lockTimeout: string | undefined;
  let statementTimeout: string | undefined;
  let skipAutoAppGrant = false;
  const appGrantTables: string[] = [];
  const appGrantSequences: string[] = [];
  const seenTables = new Set<string>();
  const seenSequences = new Set<string>();

  const lines = sql.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = (lines[i] ?? "").trim();
    if (trimmed === "") continue;
    if (!trimmed.startsWith("--")) break;

    const lineNo = i + 1;
    const lockMatch = LOCK_TIMEOUT_LINE_RE.exec(trimmed);
    if (lockMatch) {
      lockTimeout = parseTimeoutDirectiveValue("lock-timeout", lockMatch[1] ?? "", lockTimeout, lineNo);
      continue;
    }
    const stmtMatch = STATEMENT_TIMEOUT_LINE_RE.exec(trimmed);
    if (stmtMatch) {
      statementTimeout = parseTimeoutDirectiveValue(
        "statement-timeout",
        stmtMatch[1] ?? "",
        statementTimeout,
        lineNo,
      );
      continue;
    }
    const grantTableMatch = APP_GRANT_TABLE_LINE_RE.exec(trimmed);
    if (grantTableMatch) {
      appGrantTables.push(
        parseAppGrantDirectiveValue("app-grant-table", grantTableMatch[1] ?? "", seenTables, lineNo),
      );
      continue;
    }
    const grantSeqMatch = APP_GRANT_SEQUENCE_LINE_RE.exec(trimmed);
    if (grantSeqMatch) {
      appGrantSequences.push(
        parseAppGrantDirectiveValue(
          "app-grant-sequence",
          grantSeqMatch[1] ?? "",
          seenSequences,
          lineNo,
        ),
      );
      continue;
    }
    if (SKIP_AUTO_APP_GRANT_LINE_RE.test(trimmed)) {
      skipAutoAppGrant = true;
    }
  }

  if (skipAutoAppGrant && (appGrantTables.length > 0 || appGrantSequences.length > 0)) {
    throw new MigrationDirectiveError(
      "skip-auto-app-grant cannot be combined with app-grant-table / app-grant-sequence",
    );
  }

  return {
    noTransaction: /^--\s*no-transaction\b/im.test(sql),
    lockTimeout: lockTimeout ?? DEFAULT_COMMERCIAL_LOCK_TIMEOUT,
    statementTimeout: statementTimeout ?? DEFAULT_COMMERCIAL_STATEMENT_TIMEOUT,
    skipAutoAppGrant,
    appGrantTables,
    appGrantSequences,
  };
}

function validateOwnerRole(ownerRole: string | undefined): string | undefined {
  if (ownerRole === undefined || ownerRole === "") return undefined;
  if (!PG_ROLE_IDENT_RE.test(ownerRole)) {
    throw new MigrationDirectiveError(
      `invalid ownerRole \`${ownerRole}\` (must match ${PG_ROLE_IDENT_RE})`,
    );
  }
  return ownerRole;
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

/**
 * F3: 单文件受控手工迁移顺序守卫(纯函数):
 *   1. 先执行 `verifyIntegrity(files, alreadyApplied)`;
 *   2. 在全部冻结 4 位历史迁移跑齐前,严禁提前执行首个 `20\d{12}_*` 时间戳迁移
 *      (否则后续 runner 会因残留未应用 4 位号永久锁死升级);
 *   3. 执行 4 位历史迁移时,必须按序执行下一支未应用历史迁移,禁止跳过中间历史号。
 */
export function verifyManualApplyOrder(
  files: ReadonlyArray<{ version: string; file: string }>,
  alreadyApplied: ReadonlySet<string>,
  targetVersion: string,
): void {
  verifyIntegrity(files, alreadyApplied);
  const unappliedLegacy = files
    .filter((f) => !isTimestampMigrationVersion(f.version) && !alreadyApplied.has(f.version))
    .sort((a, b) => (a.version < b.version ? -1 : a.version > b.version ? 1 : 0));

  if (isTimestampMigrationVersion(targetVersion)) {
    if (unappliedLegacy.length > 0) {
      throw new MigrationIntegrityError(
        `cannot apply timestamp migration ${targetVersion} while ${unappliedLegacy.length} frozen 4-digit legacy migration(s) remain unapplied (next required: ${unappliedLegacy[0]!.version})`,
      );
    }
    return;
  }

  if (unappliedLegacy.length > 0 && unappliedLegacy[0]!.version !== targetVersion) {
    throw new MigrationIntegrityError(
      `cannot skip frozen legacy migration(s): next required migration is ${unappliedLegacy[0]!.version}, got ${targetVersion}`,
    );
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

async function verifyEffectiveOwnerRole(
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

export class MigrationIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MigrationIntegrityError";
  }
}

export class MigrationDirectiveError extends MigrationIntegrityError {
  constructor(message: string) {
    super(message);
    this.name = "MigrationDirectiveError";
  }
}

/**
 * 完整性校验:
 *   (a) schema_migrations 里的 version 必须每条都能在 dir 中找到对应 .sql,
 *       否则抛(防止历史文件被删)
 *   (b) 对历史 4 位号迁移:任何 unapplied 版本必须严格 > max(applied),且一旦库里
 *       已应用过 14 位时间戳迁移,不再允许新增任何 4 位迁移(fail-closed);
 *       对 14 位时间戳迁移(`20\d{12}_*`):允许同代不同分支并发产生的时间戳迁移按
 *       未应用集合顺序执行(仍受 schema_migrations 去重与 `-- order-dependency:` 保护)。
 */
export function verifyIntegrity(
  files: ReadonlyArray<{ version: string; file: string }>,
  applied: ReadonlySet<string>,
): void {
  const fileVersions = new Set(files.map((f) => f.version));
  // (a) 已 applied 的文件是否还在
  const missing: string[] = [];
  for (const v of applied) {
    if (!fileVersions.has(v)) missing.push(v);
  }
  if (missing.length > 0) {
    throw new MigrationIntegrityError(
      `applied migration(s) missing from dir: ${missing.sort().join(", ")}`,
    );
  }

  // (b) 4 位历史号保留严格递增门;14 位时间戳迁移允许同代并行分支乱序合并后按序补跑
  if (applied.size === 0) return;
  let maxApplied = "";
  let hasAppliedTimestamp = false;
  for (const v of applied) {
    if (v > maxApplied) maxApplied = v;
    if (isTimestampMigrationVersion(v)) hasAppliedTimestamp = true;
  }

  const outOfOrder: string[] = [];
  const legacyAfterTimestamp: string[] = [];
  for (const { version } of files) {
    if (applied.has(version)) continue;
    if (isTimestampMigrationVersion(version)) continue;
    if (hasAppliedTimestamp) {
      legacyAfterTimestamp.push(version);
    } else if (version < maxApplied) {
      outOfOrder.push(version);
    }
  }
  if (legacyAfterTimestamp.length > 0) {
    throw new MigrationIntegrityError(
      `legacy 4-digit migration(s) ${legacyAfterTimestamp.sort().join(", ")} cannot be added after timestamp migration (${maxApplied}); use a 14-digit UTC timestamp migration prefix (YYYYMMDDHHMMSS_<slug>.sql)`,
    );
  }
  if (outOfOrder.length > 0) {
    throw new MigrationIntegrityError(
      `out-of-order migration(s) ${outOfOrder.sort().join(", ")} are older than latest applied (${maxApplied}); bump their version so they sort after the latest applied migration`,
    );
  }
}

/**
 * 顺序依赖前置断言(完整性校验 c)。
 *
 * 多分支并行时,占大号的一支必须等占小号的那支先合并并 apply —— 这条依赖靠 (b) 是
 * 检测不到的:(b) 只会在**小号那支**部署时才发现自己 out-of-order,于是整个迁移运行
 * fail-closed,炸在没做错任何事的一方身上,排查成本极高。
 *
 * 这里让占大号的一方在 apply 之前就自检:声明了 `-- order-dependency: X` 而 X 既未
 * applied、也不在本次目录里(即不会在同一次运行中先被应用)→ 立刻 fail-closed,
 * 且错误信息直接说明该先合并哪一支。
 *
 * 只检查**待应用**的迁移:已 applied 的那些,依赖在当时已被满足,重放校验只会把
 * 历史噪声变成新的部署阻塞。未声明的迁移零行为变化(存量迁移全部无声明)。
 */
async function assertCatalogValid(
  files: ReadonlyArray<{ version: string; file: string }>,
  opts: {
    explicitFreezeVersions?: ReadonlySet<string>;
    testCatalogMode?: TestCatalogMode;
    managedProduction: boolean;
  },
): Promise<void> {
  // F4: 正式与测试路径均始终加载商业冻结清单 scripts/migration-legacy-freeze.json,
  // 从而在子集回放时也能识别 0102/0103/0130/0134/0135/0246/0247 合法重号且永不因目录换名漏检。
  const legacyFreezeVersions =
    opts.explicitFreezeVersions ?? (await loadDefaultLegacyFreezeVersions());
  const enforceLegacyFreeze =
    opts.managedProduction ||
    opts.explicitFreezeVersions !== undefined ||
    opts.testCatalogMode !== "synthetic";
  const requireExactLegacyFreezeSet =
    opts.managedProduction && opts.testCatalogMode === undefined;

  const violations = validateMigrationCatalog(
    files.map((f) => f.version),
    {
      legacyFreezeVersions,
      enforceLegacyFreeze,
      requireExactLegacyFreezeSet,
    },
  );
  if (violations.length > 0) {
    throw new MigrationIntegrityError(
      `migration catalog violation(s):\n  - ${violations.map((v) => `[${v.code}] ${v.message}`).join("\n  - ")}`,
    );
  }
}

async function assertOrderDependencies(
  files: ReadonlyArray<{ version: string; file: string }>,
  applied: ReadonlySet<string>,
  dir: string,
): Promise<void> {
  const pendingFiles = files.filter((f) => !applied.has(f.version));
  if (pendingFiles.length === 0) return;

  const known = new Set<string>(applied);
  for (const f of files) known.add(f.version);

  const pending = await Promise.all(
    pendingFiles.map(async (f) => ({
      version: f.version,
      sql: await readFile(path.join(dir, f.file), "utf8"),
    })),
  );

  const violations = verifyOrderDependencies(pending, known);
  if (violations.length > 0) {
    throw new MigrationIntegrityError(
      `order-dependency violation(s):\n  - ${violations.join("\n  - ")}`,
    );
  }

  for (const { version, sql } of pending) {
    try {
      const directives = parseMigrationDirectives(sql);
      if (!directives.noTransaction && isTimestampMigrationVersion(version)) {
        assertNoExplicitTransactionControl(sql, version);
      }
    } catch (err) {
      if (err instanceof MigrationDirectiveError) {
        throw new MigrationDirectiveError(`${version}: ${err.message}`);
      }
      throw err;
    }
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
    for (const stmt of buildCommercialTimeoutStatements(directives, "local")) {
      await client.query(stmt);
    }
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
    for (const stmt of buildCommercialTimeoutStatements(directives, "session")) {
      await client.query(stmt);
    }
    if (ownerRole && prevRole !== ownerRole) {
      await client.query(`SET ROLE ${quotePgIdent(ownerRole)}`);
      roleChanged = true;
    }
    const stmts = splitSqlStatements(sql);
    for (let idx = 0; idx < stmts.length; idx += 1) {
      try {
        await client.query(stmts[idx]!);
      } catch (stmtErr) {
        attachMigrationFailureContext(stmtErr, {
          version,
          step: `${idx + 1}/${stmts.length}`,
        });
        throw stmtErr;
      }
    }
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
    ownerRole?: string;
    onConnectionDirty?: (err: unknown) => void;
  },
): Promise<ApplySingleMigrationResult> {
  const { version, sql, ownerRole, onConnectionDirty } = params;
  const { prevRole, sessionUser } = await readCurrentSessionRole(client, ownerRole);
  let roleChanged = false;
  let restoreError: unknown;
  try {
    if (ownerRole && prevRole !== ownerRole) {
      await client.query(`SET ROLE ${quotePgIdent(ownerRole)}`);
      roleChanged = true;
    }
    const stmts = splitSqlStatements(sql);
    for (let idx = 0; idx < stmts.length; idx += 1) {
      try {
        await client.query(stmts[idx]!);
      } catch (stmtErr) {
        attachMigrationFailureContext(stmtErr, {
          version,
          step: `${idx + 1}/${stmts.length}`,
        });
        throw stmtErr;
      }
    }
    try {
      await client.query("INSERT INTO schema_migrations(version) VALUES ($1)", [version]);
    } catch (ledgerErr) {
      attachMigrationFailureContext(ledgerErr, { version, step: "postflight-ledger" });
      throw ledgerErr;
    }
  } finally {
    if (roleChanged) {
      const restoreRoleSql = buildRestoreRoleSql(prevRole, sessionUser);
      restoreError = await runRestoreSteps([() => client.query(restoreRoleSql)], onConnectionDirty);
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
    commercialGuards: boolean;
    isTimestamp: boolean;
    ownerRole?: string;
    shouldApplyDeclaredGrants: boolean;
  },
): Promise<ApplySingleMigrationResult> {
  const { version, sql, directives, commercialGuards, isTimestamp, ownerRole } = params;
  const localTimeouts = commercialGuards
    ? buildCommercialTimeoutStatements(directives, "local")
    : [];
  const executableSql = isTimestamp ? sql : stripOuterTransactionBlockForLegacy(sql);
  let granted: ApplySingleMigrationResult = { grantedTables: [], grantedSequences: [] };

  await client.query("BEGIN");
  try {
    if (ownerRole) {
      await client.query(`SET LOCAL ROLE ${quotePgIdent(ownerRole)}`);
    }
    for (const stmt of localTimeouts) {
      await client.query(stmt);
    }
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
          ownerRole,
          onConnectionDirty,
        });
  }
  return await applyTransactionalMigration(client, {
    version,
    sql,
    directives,
    commercialGuards,
    isTimestamp,
    ownerRole,
    shouldApplyDeclaredGrants,
  });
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
