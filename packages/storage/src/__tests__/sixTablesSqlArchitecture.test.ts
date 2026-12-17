/**
 * 架构测试(RFC-v5-sessions-pg D6b 防漂移)——**master 六张权威表的 SQL 字面量白名单**。
 *
 * 迁 PG 后,master 六表(client_sessions / client_session_archive_chunks /
 * client_session_archived_ids / server_authored_request_map / pending_usage_patches /
 * wechat_bindings)的权威被 backend 抽象收口:SQLite 实现在 storage、PG 实现在 commercial,
 * 业务决策在引擎中立的 plan 层。**任何 backend / 迁移工具以外的代码直接对这六张表写 SQL,
 * 都会绕过该抽象、在双 backend 之间制造漂移(一边改了另一边没跟上)或直连权威表破坏单一权威**。
 *
 * 本测试 grep 全仓 `.ts`(排除 __tests__ 测试文件),断言:除下面白名单外,无源码含对六张表名
 * 的 SQL **语句上下文**字面量(FROM/INTO/UPDATE/JOIN/TABLE/TRUNCATE + 表名)。白名单 = 合法的
 * backend / 迁移 / 已裁决 deprecated 的 SQLite-only 工具:
 *   - storage backend:sessionsDb.ts(SQLite 六表)、wechatBindings.ts(SQLite wechat)、
 *     clientSessionsPlan.ts(纯决策层,无 SQL,防御性列入)
 *   - commercial backend:db/pgSessionsBackend.ts(PG 六表)、db/sessionsStoreAuthority.ts
 *     (只触状态机表,防御性列入)
 *   - commercial GoalState PG 权威:goal/goalStateService.ts。mutation 必须在同一事务内先锁
 *     client_sessions 归属行,再跨 session_goals/tape/pending 聚合并 CAS;拆到普通 backend
 *     调用会丢失同事务 ownership fence,因此只对白名单中的该权威服务保留直读
 *   - 迁移/割接工具:scripts/v5-sessions-backfill-pg.ts
 *   - RFC §5b 已裁决 deprecated 的 SQLite-only 运维/迁移工具(master 割接后不用于生产,仅
 *     个人版/留档库):storage/sessionsMigrate.ts、scripts/v5-sessions-spill-archive.ts、
 *     scripts/sessions-fix-oversized.ts
 *   -(.sql 迁移文件不在扫描面 —— schema 权威本就该 CREATE 这些表;shell 脚本 .sh 亦不扫。)
 *
 * 加新的权威表读写点 → **必须走 backend 接口**(sessionsDb.ts 导出的委托函数),而非直连 SQL;
 * 若确有新的合法 backend/工具文件,显式加进下方白名单并说明理由(而非放宽正则)。
 *
 * Run: npx tsx --test packages/storage/src/__tests__/sixTablesSqlArchitecture.test.ts
 */
import assert from "node:assert/strict"
import { type Dirent, readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, test } from "node:test"

const here = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(here, "../../../..")

// 六张 master 权威表(RFC 范围)。
const AUTH_TABLES = [
  "client_sessions",
  "client_session_archive_chunks",
  "client_session_archived_ids",
  "server_authored_request_map",
  "pending_usage_patches",
  "wechat_bindings",
] as const

// SQL 语句上下文正则:表名紧跟 SQL 关键字(可带双引号标识符)。case-insensitive。只匹配"真 SQL"
// 上下文,避免把注释/字段名里的裸表名当违规(client_sessions\b 的 \b 也天然不误伤单数留档表
// client_sessions_archive)。
const SQL_CONTEXT = new RegExp(
  `\\b(?:FROM|INTO|UPDATE|JOIN|TRUNCATE|TABLE)\\s+"?(?:${AUTH_TABLES.join("|")})"?\\b`,
  "i",
)

// 白名单(相对 REPO_ROOT 的 POSIX 路径)。理由见文件顶注。
const WHITELIST = new Set<string>([
  "packages/storage/src/sessionsDb.ts",
  // sessionsDb.ts 的拆分模块(OCV5-485 / OCV5-928):同一 SQLite sessions 权威,只是按职责分文件。
  "packages/storage/src/sessions/schemaClientSessions.ts",
  "packages/storage/src/sessions/clientSessionsWrite.ts",
  "packages/storage/src/sessions/clientSessionsRead.ts",
  "packages/storage/src/sessions/clientSessionsTimeline.ts",
  "packages/storage/src/sessions/usageAggregation.ts",
  "packages/storage/src/sessions/wechatBindingsSqlite.ts",
  "packages/storage/src/sessionsDbProjects.ts",
  "packages/storage/src/sessionsDbSidebar.ts",
  "packages/storage/src/wechatBindings.ts",
  "packages/storage/src/clientSessionsPlan.ts",
  "packages/storage/src/sessionsMigrate.ts",
  "packages/commercial/src/db/pgSessionsBackend.ts",
  // #1200: PG sessions backend 的快照拆分模块；在调用方同一 REPEATABLE READ
  // READ ONLY 事务内读取 session 归属、dispatch 与帧，不能另开 backend 事务。
  "packages/commercial/src/db/sessionSnapshot.ts",
  // #1200: 快照积分只读投影在同一事务内合并已落 tape 与 pending 的实际扣费，
  // 按 request_id 去重；不写六表，另开事务会让两种归属之间的迁移被漏计/重计。
  "packages/commercial/src/billing/dispatchSettledCredits.ts",
  // OCV5-607: PG sessions backend 拆分；在同一只读事务内验证归属与完整原生存档，
  // 仍由 pgSessionsBackend 委托并注入原 batch validators，不新增业务 SQL 入口。
  "packages/commercial/src/db/pgCcbTranscriptRestore.ts",
  // OCV5-614: bounded, SELECT-only PG metadata/exact-call reader. Billing delegates
  // to this backend module; no history hydration or session mutation is introduced.
  "packages/commercial/src/db/modelSwitchCostContextReader.ts",
  // OCV5-509: the refused-recovery card sweep, split out of pgSessionsBackend for its size cap;
  // it writes only through the backend card writer under the session row lock.
  "packages/commercial/src/db/refusedRecoveryCards.ts",
  // Durable live-turn frame journal 是 commercial PG sessions backend 的拆分模块；它在同一
  // 事务内校验 client_sessions 租户归属并读写新的 live stream/frame 表，不能经另一个
  // backend 调用拆开 ownership snapshot。
  "packages/commercial/src/db/liveTurnFrames.ts",
  // liveTurnFrames.ts 的 retire/clear 拆分模块：与 liveTurnFrames.ts 同属 PG sessions backend
  // 权威，在同一事务内只读校验 client_sessions 租户归属后再清理 live frame，不写六表。
  "packages/commercial/src/db/liveFrameRetirement.ts",
  "packages/commercial/src/db/sessionsStoreAuthority.ts",
  "packages/commercial/src/goal/goalStateService.ts",
  // Exact-turn waiver 必须在同一 PG 事务内完成退款、定向站内信、pending→applied，
  // 并推进包含该 turn 的会话 sync version。普通 sessions backend 会另开事务，无法保持
  // 这组写入的原子可见性；因此只为该事务权威服务保留这一个精确文件例外。
  "packages/commercial/src/billing/refund.ts",
  // 批D D3:session_goals 终态离场 sweeper(retention 单一权威模块)。对 client_sessions 仅
  // **只读 JOIN deleted_at**(判定"会话已软删")——不写六表、不绕 ownership fence;放 backend
  // 反而把 goal 域的离场语义搬进 sessions backend,内聚更差。写入面仍只经白名单 backend。
  "packages/commercial/src/admin/auditRetention.ts",
  // 超管历史 tape 恢复必须在同一事务内锁住 session 热锚点、source/recovery tapes、
  // crashed dispatch 和两侧计费 key，再写审计授权；这里只直读 session/archived-id
  // 权威作 ownership/anchor fence，拆成普通 backend 调用会丢失该原子边界。
  "packages/commercial/src/admin/turnTapeRecovery.ts",
  // 07-18 债偿:turn dispatch reconciler ⓪ 臂(会话亡自动结案)。与 auditRetention 同构:对
  // client_sessions 仅**只读 LEFT JOIN**(id+user_id 归属 + deleted_at 墓碑,判定"用户面已
  // 消失"的 open dispatch)——不写六表;dispatch 域的离场判定放 sessions backend 反而内聚更差。
  "packages/commercial/src/dispatch/turnDispatchStore.ts",
  // Recovery-store carrier lookup reads the same owner's non-deleted session in
  // one SELECT. No session writes; WS transport delegates this decision here.
  "packages/commercial/src/dispatch/turnRecoveryStore.ts",
  // One read-only ledger reconciliation statement snapshots pending/tape costs
  // with usage and journals; the operator executes under BEGIN READ ONLY.
  "packages/commercial/src/billing/turnLabelLedgerReconcile.ts",
  // SELECT-only split of modelSwitchCostContextReader: whole-session failed-start
  // proof keeps the same uid/deleted_at/history predicates in one database read.
  "packages/commercial/src/db/modelSwitchCostFailedStart.ts",
  // PG metadata backend split: rename/patch both delegate here; receipt and xmin
  // CAS share the caller's runner and FOR UPDATE ownership lock (OCV5-610/624).
  "packages/commercial/src/db/sessionMetadataApproval.ts",
  // Help actor reads session ownership/tombstone with dispatch, user and security
  // epoch in a single snapshot. It never writes any of the six authority tables.
  "packages/commercial/src/system-assistant/helpActor.ts",
  // P0 v2.1 §3.5 Stage 5 onlineTurnFence locks client_sessions (SELECT ... FOR SHARE)
  // inside the exact same PG receipt transaction as users/orgs/turn_dispatches/receipts;
  // splitting through sessions backend would lose the atomic fence. Never writes the six tables.
  "packages/commercial/src/system-assistant/pgReceipts.ts",
  // Settle-time usage attribution snapshots chat_projects.board_project_id via a
  // read-only JOIN of client_sessions on the same billing client/transaction.
  // It does not write the six tables. Routing through sessions backend would
  // open a second transaction and lose the settle-time bind snapshot.
  "packages/commercial/src/billing/boardProjectAttribution.ts",
  // #1237: /api/me/usage ledger rows read the owner's session title through one
  // SELECT-only LEFT JOIN of client_sessions, bounded to the caller's uid and ledger ids.
  "packages/commercial/src/billing/ledgerRowContext.ts",
  // Orphan dispatch finalize owns one atomic PG transaction: lock dispatch + lock the
  // tenant session row + append a visible tapeless fallback + close the dispatch.
  // Splitting the session projection through a backend call would lose that fence.
  "packages/commercial/src/dispatch/turnDispatchReconciler.ts",
  // OCV5-940: split of turnDispatchReconciler orphan visible-fallback projection; executes inside
  // the exact same single atomic PG transaction under the dispatch + tenant session row lock.
  "packages/commercial/src/dispatch/visibleFallbackProjection.ts",
  "scripts/v5-sessions-backfill-pg.ts",
  "scripts/v5-sessions-spill-archive.ts",
  "scripts/sessions-fix-oversized.ts",
  // OCV5-380: selfhost one-off backfill of output assets the old container collector left in its local
  // SQLite (scripts/*selfhost* is selfhost deploy scope, never run on commercial). Its only six-table SQL is
  // a read-only lookup of client_sessions to classify each row by tenant before one insert transaction.
  "scripts/v5-selfhost-backfill-output-assets.ts",
  // OCV5-933: hosted sites referral activation executes a read-only EXISTS check on client_sessions
  // inside the referral INSERT query to verify referred-user activity; never writes any of the six tables.
  "packages/commercial/src/sites/siteOverhaulRepo.ts",
])

// 权威 backend 拆分目录白名单前缀(OCV5-928:PG sessions backend 拆分模块与 pgSessionsBackend.ts 同属单一 PG 权威)。
const WHITELIST_DIR_PREFIXES = [
  "packages/commercial/src/db/sessions/",
] as const

function isWhitelistedPath(rel: string): boolean {
  return WHITELIST.has(rel) || WHITELIST_DIR_PREFIXES.some((prefix) => rel.startsWith(prefix))
}

// This operator pins every journal/finalizer query to one client and proves all
// financial relations resolve to pg_temp before admission. Only these two TEMP
// DDL statements are legal; this does NOT whitelist future persistent SQL, the
// whole file, or other files sharing a directory/name prefix.
const TEMP_SHADOW_TOOL = "scripts/ocv5-289/boxToolFetchLiveProbe.ts"
const TEMP_SHADOW_LINES = new Set([
  'await client.query("CREATE TEMP TABLE pending_usage_patches (LIKE public.pending_usage_patches INCLUDING ALL)");',
  'await client.query("CREATE TEMP TABLE client_sessions (LIKE public.client_sessions INCLUDING ALL)");',
])
function isAllowedTempShadowSql(relativePath: string, line: string): boolean {
  return relativePath === TEMP_SHADOW_TOOL && TEMP_SHADOW_LINES.has(line.trim())
}

// 扫描根目录(仓内一级)。node_modules/dist/.git 等在遍历时剪掉。
const SCAN_ROOTS = ["packages", "scripts"]
const PRUNE_DIRS = new Set(["node_modules", "dist", ".git", "build", "coverage", ".turbo", "__tests__"])

function walkTsFiles(dir: string, out: string[]): void {
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true }) as Dirent[]
  } catch {
    return
  }
  for (const e of entries) {
    const full = join(dir, e.name)
    if (e.isDirectory()) {
      if (PRUNE_DIRS.has(e.name)) continue
      walkTsFiles(full, out)
    } else if (e.isFile()) {
      // 只扫 .ts(非 .tsx / 非 .d.ts / 非 .test.ts);SQL 权威是后端 .ts 的事。
      if (e.name.endsWith(".ts") && !e.name.endsWith(".d.ts") && !e.name.endsWith(".test.ts")) {
        out.push(full)
      }
    }
  }
}

describe("架构:master 六张权威表 SQL 字面量白名单(RFC D6b)", () => {
  test("除 backend / 迁移 / deprecated 工具白名单外,无代码直接对六表写 SQL", () => {
    const files: string[] = []
    for (const root of SCAN_ROOTS) walkTsFiles(join(REPO_ROOT, root), files)
    // 遍历自洽性:至少扫到若干文件(防路径推导错导致空扫而假绿)。
    assert.ok(files.length > 50, `扫描面异常小(${files.length} 文件),REPO_ROOT 可能推导错: ${REPO_ROOT}`)

    const violations: string[] = []
    for (const abs of files) {
      const rel = relative(REPO_ROOT, abs).split("\\").join("/")
      if (isWhitelistedPath(rel)) continue
      let text: string
      try {
        text = readFileSync(abs, "utf8")
      } catch {
        continue
      }
      const lines = text.split("\n")
      for (let i = 0; i < lines.length; i++) {
        if (SQL_CONTEXT.test(lines[i]) && !isAllowedTempShadowSql(rel, lines[i])) {
          violations.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 120)}`)
        }
      }
    }

    assert.equal(
      violations.length,
      0,
      "以下非白名单文件含对 master 六张权威表的直接 SQL(应走 backend 接口,或若确系合法" +
        " backend/工具则显式加入白名单并注明理由):\n" +
        violations.join("\n"),
    )
  })

  test("白名单自洽:每个白名单文件都真实存在(防陈旧路径)", () => {
    for (const rel of [...WHITELIST, TEMP_SHADOW_TOOL]) {
      const abs = join(REPO_ROOT, rel)
      assert.doesNotThrow(() => readFileSync(abs, "utf8"), `白名单文件不存在(路径陈旧?): ${rel}`)
    }
  })

  test("TEMP operator exception cannot admit persistent SQL, another file, or near-matching DDL", () => {
    for (const line of TEMP_SHADOW_LINES) {
      assert.equal(isAllowedTempShadowSql(TEMP_SHADOW_TOOL, line), true)
      assert.equal(isAllowedTempShadowSql("scripts/ocv5-289/anotherProbe.ts", line), false)
      assert.equal(isAllowedTempShadowSql(TEMP_SHADOW_TOOL, line.replace("TEMP ", "")), false)
    }
    for (const line of ['await client.query("UPDATE client_sessions SET user_id=3");',
      'await client.query("DELETE FROM pending_usage_patches");',
      'await client.query("CREATE TEMP TABLE client_sessions AS SELECT * FROM public.client_sessions");']) {
      assert.equal(SQL_CONTEXT.test(line), true)
      assert.equal(isAllowedTempShadowSql(TEMP_SHADOW_TOOL, line), false)
    }
  })

})
