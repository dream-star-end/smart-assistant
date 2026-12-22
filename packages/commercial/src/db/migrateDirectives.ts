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

export interface ExplicitMigrationTimeouts {
  lockTimeout?: string;
  statementTimeout?: string;
}

/**
 * 仅对显式声明的超时项生成 GUC 语句(供 selfhost/非托管迁移在不注入商业默认超时与 GRANT 的前提下
 * 覆盖连接池 30s 默认 `statement_timeout`,例如大表 `CREATE INDEX CONCURRENTLY`)。
 */
export function buildExplicitTimeoutStatements(
  timeouts: ExplicitMigrationTimeouts,
  scope: "local" | "session",
): string[] {
  const prefix = scope === "local" ? "SET LOCAL" : "SET";
  const stmts: string[] = [];
  if (timeouts.lockTimeout !== undefined) {
    if (!MIGRATION_TIMEOUT_VALUE_RE.test(timeouts.lockTimeout)) {
      throw new MigrationDirectiveError(
        `invalid lock_timeout value \`${timeouts.lockTimeout}\` (expected e.g. 3s, 10s, 500ms, 5min)`,
      );
    }
    stmts.push(`${prefix} lock_timeout = '${timeouts.lockTimeout}'`);
  }
  if (timeouts.statementTimeout !== undefined) {
    if (!MIGRATION_TIMEOUT_VALUE_RE.test(timeouts.statementTimeout)) {
      throw new MigrationDirectiveError(
        `invalid statement_timeout value \`${timeouts.statementTimeout}\` (expected e.g. 60s, 300s, 5min)`,
      );
    }
    stmts.push(`${prefix} statement_timeout = '${timeouts.statementTimeout}'`);
  }
  return stmts;
}

/**
 * 生成商业版超时保护语句(事务内用 `SET LOCAL`,`-- no-transaction` 用会话级 `SET`)。
 * 再次用白名单校验入参,杜绝拼接注入。
 */
export function buildCommercialTimeoutStatements(
  directives: Pick<MigrationDirectives, "lockTimeout" | "statementTimeout">,
  scope: "local" | "session",
): string[] {
  return buildExplicitTimeoutStatements(
    {
      lockTimeout: directives.lockTimeout,
      statementTimeout: directives.statementTimeout,
    },
    scope,
  );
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

function scanMigrationHeaderDirectives(sql: string): {
  lockTimeout?: string;
  statementTimeout?: string;
  skipAutoAppGrant: boolean;
  appGrantTables: string[];
  appGrantSequences: string[];
} {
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
    lockTimeout,
    statementTimeout,
    skipAutoAppGrant,
    appGrantTables,
    appGrantSequences,
  };
}

export function parseExplicitTimeoutDirectives(sql: string): ExplicitMigrationTimeouts {
  const scanned = scanMigrationHeaderDirectives(sql);
  return {
    ...(scanned.lockTimeout !== undefined ? { lockTimeout: scanned.lockTimeout } : {}),
    ...(scanned.statementTimeout !== undefined
      ? { statementTimeout: scanned.statementTimeout }
      : {}),
  };
}

export function parseMigrationDirectives(sql: string): MigrationDirectives {
  const scanned = scanMigrationHeaderDirectives(sql);
  return {
    noTransaction: /^--\s*no-transaction\b/im.test(sql),
    lockTimeout: scanned.lockTimeout ?? DEFAULT_COMMERCIAL_LOCK_TIMEOUT,
    statementTimeout: scanned.statementTimeout ?? DEFAULT_COMMERCIAL_STATEMENT_TIMEOUT,
    skipAutoAppGrant: scanned.skipAutoAppGrant,
    appGrantTables: scanned.appGrantTables,
    appGrantSequences: scanned.appGrantSequences,
  };
}

export function validateOwnerRole(ownerRole: string | undefined): string | undefined {
  if (ownerRole === undefined || ownerRole === "") return undefined;
  if (!PG_ROLE_IDENT_RE.test(ownerRole)) {
    throw new MigrationDirectiveError(
      `invalid ownerRole \`${ownerRole}\` (must match ${PG_ROLE_IDENT_RE})`,
    );
  }
  return ownerRole;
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
