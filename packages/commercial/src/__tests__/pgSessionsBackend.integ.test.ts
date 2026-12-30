import { automaticRetryStatus, InboundMessage } from '@openclaude/protocol';
import { Value } from '@sinclair/typebox/value';
// pgSessionsBackend 集成 + 并发契约测试(RFC-v5-sessions-pg §9)。
//
// 需 PG fixture(openclaude_test，与其它 integ 同库)。为不污染共享 public schema，本套件在
// 专用 schema `oc_p2_sessions_test` 里 apply 0066/0078 WeChat outbox + 0134 六表 + 状态机表
// + 0147 lossless tape + GoalState placeholder migration
// (pool 走 search_path 隔离)，
// 收尾 DROP SCHEMA CASCADE。无 PG → skip（与既有 integ 模式一致）。
//
// 覆盖:
//   · contract 核心路径:upsert / append / appendForRequest / appendCostCredits / 双 miss 收敛 /
//     drainDelegate / 删除级联 / readArchived 分页 / wechat CRUD / 逻辑版本单调
//   · §9 双连接 barrier 并发:N 并发 append(_seq 唯一严格递增)/ appendForRequest vs
//     appendCostCredits 双 miss 两序收敛 / upsert stale 竞态

import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createServer } from "node:http";
import { request as undiciRequest } from "undici";
import { Pool } from "pg";
import type { ClientSession, ClientTimelineCursor, MessageLike } from "@openclaude/storage";
import {
  formatMessageReplyPrompt,
  LOSSLESS_TURN_TAPE_PART_BYTES,
  LOSSLESS_TURN_TAPE_VERSION,
  turnRecoveryAttemptIdentity,
  turnRecoveryIdentity,
} from "@openclaude/protocol";
import { createHash, randomUUID } from "node:crypto";
import "../bootstrap/pgSessionsRuntimeDeps.js";
import {
  createPgSessionsBackend,
  startSessionsGcSweeper,
  _setPhaseASqlObserver,
  _resetAutomaticRecoveryReconcileSkipsForTest,
  _prepareLosslessTurnTapeOutsideLocks,
  _stagePreparedLosslessTurnRecords,
  LOSSLESS_TURN_RECORD_STAGE_BATCH_SIZE,
  type PgSessionsBackend,
} from "../db/pgSessionsBackend.js";
import {
  convergeFinalizedTapeLiveStreams,
  importRolloutLiveFrames,
  persistGatewayLiveFrame,
  pruneProjectedLiveFrames,
  readClientSessionLiveFrames,
  reconcileLiveStreamWithFinalTape,
  retireDeadLiveStreams,
} from "../db/liveTurnFrames.js";
import {
  casAdmittedToAccepted,
  casAdmittedToRejecting,
  casToManualReconcile,
  backfillDispatchTraceId,
  casToTerminal,
  getDispatch,
  getDispatchByBillingRequestId,
  resolveManualReconcile,
  scanOpenSessionGone,
} from "../dispatch/turnDispatchStore.js";
import { runReconcileTick } from "../dispatch/turnDispatchReconciler.js";
import {
  claimDueRecoveryJobs,
  markRecoveryContainerReceipt,
  releaseRecoveryPreReceipt,
} from "../dispatch/turnRecoveryStore.js";
import { authorizeTurnTapeRecovery } from "../admin/turnTapeRecovery.js";
import {
  claimDueMaterializationJobs,
  renewMaterializationLease,
} from "../db/turnTapeJobs.js";
import { _sanitizeMasterHistoricalMessagesForFrame } from "../ws/userChatBridge.js";
import {
  makeServerAuthoredHandler,
  SERVER_AUTHORED_PATH,
  type ServerAuthoredStorage,
} from "../http/internalServerAuthored.js";
import type { ContainerIdentityRepo } from "../auth/containerIdentity.js";
import { prepareSessionRowResetForTest } from "./helpers/sessionRows.js";

const TEST_DB_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://test:test@127.0.0.1:55432/openclaude_test";
const REQUIRE_TEST_DB = process.env.CI === "true" || process.env.REQUIRE_TEST_DB === "1";
const SCHEMA = "oc_p2_sessions_test";
const GENERATION = 1;
let resetSessionRows: (() => Promise<void>) | undefined;

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_0066 = path.resolve(here, "../db/migrations/0066_wechat_pointer_outbox_audit.sql");
const MIGRATION_0078 = path.resolve(here, "../db/migrations/0078_wechat_outbox_backoff_hol.sql");
const MIGRATION_0134 = path.resolve(here, "../db/migrations/0134_sessions_master_pg.sql");
const MIGRATION_0147 = path.resolve(here, "../db/migrations/0147_lossless_turn_tapes.sql");
const MIGRATION_GOAL_STATE = path.resolve(here, "../db/migrations/0159_goal_state.sql");
const MIGRATION_0157 = path.resolve(here, "../db/migrations/0157_lossless_runtime_batches.sql");
const MIGRATION_0170 = path.resolve(here, "../db/migrations/0170_durable_turn_dispatch.sql");
const MIGRATION_0175 = path.resolve(here, "../db/migrations/0175_client_session_history_revision.sql");
const MIGRATION_0173 = path.resolve(here, "../db/migrations/0173_client_session_model.sql");
const MIGRATION_0176 = path.resolve(here, "../db/migrations/0176_direct_turn_timeline.sql");
const MIGRATION_0177 = path.resolve(here, "../db/migrations/0177_unified_client_timeline.sql");
const MIGRATION_0181 = path.resolve(here, "../db/migrations/0181_turn_tape_recovery_links.sql");
const MIGRATION_0196 = path.resolve(here, "../db/migrations/0196_client_session_workspace_mode.sql");
const MIGRATION_0198 = path.resolve(here, "../db/migrations/0198_client_session_workspace_default.sql");
const MIGRATION_0201 = path.resolve(here, "../db/migrations/0201_durable_live_turn_frames.sql");
const MIGRATION_0202 = path.resolve(here, "../db/migrations/0202_turn_recovery_control.sql");
const MIGRATION_0228 = path.resolve(here, "../db/migrations/0228_turn_visible_finalize.sql");
const MIGRATION_0229 = path.resolve(here, "../db/migrations/0229_turn_finalize_integrity.sql");
const MIGRATION_0230 = path.resolve(here, "../db/migrations/0230_chat_projects.sql");
const MIGRATION_0231 = path.resolve(here, "../db/migrations/0231_turn_tape_materialization_resilience.sql");
const MIGRATION_0233 = path.resolve(here, "../db/migrations/0233_client_session_list_archived_at.sql");
const MIGRATION_0239 = path.resolve(here, "../db/migrations/0239_turn_dispatch_shutdown_ctx.sql");
const MIGRATION_0240 = path.resolve(here, "../db/migrations/0240_client_session_last_read_at.sql");
const MIGRATION_0241 = path.resolve(here, "../db/migrations/0241_raise_last_read_watermark.sql");
const MIGRATION_0243 = path.resolve(here, "../db/migrations/0243_live_unit_checkpoints.sql");
const MIGRATION_0246_CHAT_PROJECT = path.resolve(here, "../db/migrations/0246_chat_project_board_bind.sql");
const MIGRATION_0237_PROJECT_ASSETS = path.resolve(here, "../db/migrations/0237_project_assets.sql");
// OCV5-380 (selfhost P2): archive / pin / template / delete manifest on chat_projects.
const MIGRATION_0302_CHAT_PROJECT_WORKSPACE = path.resolve(here, "../db/migrations/0302_chat_project_workspace.sql");
const MIGRATION_0323 = path.resolve(here, "../db/migrations/0323_turn_dispatches_trace_id.sql");
const MIGRATION_0350 = existsSync(
  path.resolve(here, "../db/migrations/0346_commercial_perf_timeline_and_live_snapshot.sql"),
)
  ? path.resolve(here, "../db/migrations/0346_commercial_perf_timeline_and_live_snapshot.sql")
  : path.resolve(here, "../db/migrations/0350_perf_timeline_and_live_snapshot.sql");
const MIGRATION_0367 = path.resolve(here, "../db/migrations/20261208160001_tape_payload_compression_and_tier.sql");
const MIGRATION_PR2A = path.resolve(
  here,
  "../db/migrations/20261213033000_p0_authz_revocation_and_system_action_proposals.sql",
);
const MIGRATION_EXECUTION_DEVICE = path.resolve(
  here,
  "../db/migrations/20261220190000_client_session_execution_device.sql",
);

let pool: Pool;
let backend: PgSessionsBackend;
let pgAvailable = false;
let migration0176EscapedNulBackfill: {
  physical_record_count: number;
  logical_record_count: number;
  record_payload_bytes: string;
} | null = null;

async function probeAvailability(): Promise<boolean> {
  const p = new Pool({ connectionString: TEST_DB_URL, max: 1, connectionTimeoutMillis: 1500 });
  try {
    await p.query("SELECT 1");
    await p.end();
    return true;
  } catch {
    try {
      await p.end();
    } catch {
      /* ignore */
    }
    return false;
  }
}

before(async () => {
  pgAvailable = await probeAvailability();
  if (!pgAvailable) {
    if (REQUIRE_TEST_DB) throw new Error("REQUIRE_TEST_DB=1 但 PG 不可用");
    return;
  }
  // 先用无 search_path 的连接建 schema。
  const admin = new Pool({ connectionString: TEST_DB_URL, max: 1 });
  await admin.query("CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public");
  await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await admin.query(`CREATE SCHEMA ${SCHEMA}`);
  await admin.end();

  // 业务 pool 走 search_path 隔离 —— 0134 的 unqualified CREATE TABLE 落进本 schema。
  pool = new Pool({ connectionString: TEST_DB_URL, max: 10, options: `-c search_path=${SCHEMA}` });
  await pool.query(await readFile(MIGRATION_0066, { encoding: "utf8" }));
  await pool.query(await readFile(MIGRATION_0078, { encoding: "utf8" }));
  await pool.query(await readFile(MIGRATION_0134, { encoding: "utf8" }));
  await pool.query(await readFile(MIGRATION_0147, { encoding: "utf8" }));
  await pool.query(await readFile(MIGRATION_GOAL_STATE, { encoding: "utf8" }));
  await pool.query(await readFile(MIGRATION_0157, { encoding: "utf8" }));
  // 0170 会 ALTER 计费/观测三表;本套件不测它们,建最小 stub 让迁移可 apply。
  // OCV5-1019: closeVisibleOrphans / hasLiveRemoteV4Turn 读取 state/ctx/updated_at。
  await pool.query(
    `CREATE TABLE IF NOT EXISTS request_finalize_journal (
      request_id TEXT PRIMARY KEY,
      user_id BIGINT,
      state TEXT NOT NULL DEFAULT 'inflight',
      ctx JSONB NOT NULL DEFAULT '{}'::jsonb,
      error_msg TEXT,
      failure_code TEXT,
      final_credits BIGINT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
  );
  await pool.query(`CREATE TABLE IF NOT EXISTS usage_records (
    id BIGSERIAL PRIMARY KEY,
    user_id BIGINT,
    request_id TEXT,
    turn_key TEXT,
    parent_turn_key TEXT,
    status TEXT,
    output_tokens BIGINT NOT NULL DEFAULT 0,
    cache_read_tokens BIGINT NOT NULL DEFAULT 0
  )`);
  await pool.query("CREATE TABLE IF NOT EXISTS turn_traces (trace_id TEXT PRIMARY KEY)");
  await pool.query(await readFile(MIGRATION_0170, { encoding: "utf8" }));
  // 0173:client_sessions.model_id(会话级模型选择;本套件的读写 SQL 均已含该列)。
  await pool.query(await readFile(MIGRATION_0173, { encoding: "utf8" }));
  await pool.query(await readFile(MIGRATION_0175, { encoding: "utf8" }));
  // Production history legally contains JSON text escapes such as \u0000.
  // Seed one before 0176 so the migration itself (not merely the new runtime)
  // proves it never coerces the TEXT history authority through JSONB.
  const nulSessionId = "s-migration-0176-escaped-nul";
  const nulUserId = "u-migration-0176-escaped-nul";
  const nulTapeId = "a".repeat(64);
  const nulTapeSha = "b".repeat(64);
  const nulPayloads = [
    Buffer.from(JSON.stringify({ id: "nul-thinking", role: "thinking", text: "step" })),
    Buffer.from(JSON.stringify({ id: "nul-final", role: "assistant", text: "complete" })),
  ];
  const nulMessages = JSON.stringify([
    { id: "legal-json", role: "user", text: "contains\u0000escaped nul" },
    {
      id: "nul-final",
      role: "assistant",
      _turnTapeId: nulTapeId,
      _turnTapeSha256: nulTapeSha,
      _turnTapeComplete: true,
      _turnTapeRecordCount: 2,
      _turnTapeLogicalRecordCount: 2,
    },
  ]);
  await pool.query(
    `INSERT INTO client_sessions
       (id,user_id,agent_id,title,pinned,created_at,last_at,messages,message_count,updated_at)
     VALUES ($1,$2,'main','migration fixture',0,1,1,$3,2,1)`,
    [nulSessionId, nulUserId, nulMessages],
  );
  await pool.query(
    `INSERT INTO client_session_turn_tapes
       (session_id,user_id,tape_id,agent_id,turn_index,status,turn_key,tape_sha256,
        total_bytes,part_count,billing_anchor_id,created_at,finalized_at)
     VALUES ($1,$2,$3,'main',1,'completed',$4,$5,$6,1,'nul-final',1,1)`,
    [
      nulSessionId,
      nulUserId,
      nulTapeId,
      "c".repeat(64),
      nulTapeSha,
      nulPayloads.reduce((sum, payload) => sum + payload.length, 0),
    ],
  );
  for (const [ordinal, payload] of nulPayloads.entries()) {
    await pool.query(
      `INSERT INTO client_session_turn_tape_records
         (session_id,user_id,tape_id,msg_id,ordinal,role,ts,content_sha256,payload)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        nulSessionId,
        nulUserId,
        nulTapeId,
        ordinal === 0 ? "nul-thinking" : "nul-final",
        ordinal,
        ordinal === 0 ? "thinking" : "assistant",
        ordinal + 1,
        sha256(payload),
        payload,
      ],
    );
  }
  await pool.query(await readFile(MIGRATION_0176, { encoding: "utf8" }));
  await pool.query(await readFile(MIGRATION_0177, { encoding: "utf8" }));
  await pool.query(`
    CREATE TABLE users (id BIGINT PRIMARY KEY);
    INSERT INTO users(id) VALUES (1)
  `);
  await pool.query(await readFile(MIGRATION_0181, { encoding: "utf8" }));
  await pool.query(await readFile(MIGRATION_0196, { encoding: "utf8" }));
  await pool.query(await readFile(MIGRATION_0201, { encoding: "utf8" }));
  await pool.query(await readFile(MIGRATION_0202, { encoding: "utf8" }));
  await pool.query(await readFile(MIGRATION_0228, { encoding: "utf8" }));
  await pool.query(await readFile(MIGRATION_0229, { encoding: "utf8" }));
  await pool.query(await readFile(MIGRATION_0230, { encoding: "utf8" }));
  await pool.query(await readFile(MIGRATION_0231, { encoding: "utf8" }));
  await pool.query(await readFile(MIGRATION_0233, { encoding: "utf8" }));
  await pool.query(await readFile(MIGRATION_0239, { encoding: "utf8" }));
  await pool.query(await readFile(MIGRATION_0240, { encoding: "utf8" }));
  await pool.query(await readFile(MIGRATION_0241, { encoding: "utf8" }));
  await pool.query(await readFile(MIGRATION_0243, { encoding: "utf8" }));
  await pool.query(await readFile(MIGRATION_0246_CHAT_PROJECT, { encoding: "utf8" }));
  // OCV5-380: deleting a project also unlinks its assets (restorable for 30 days), so the suite needs them.
  await pool.query(await readFile(MIGRATION_0237_PROJECT_ASSETS, { encoding: "utf8" }));
  await pool.query(await readFile(MIGRATION_0302_CHAT_PROJECT_WORKSPACE, { encoding: "utf8" }));
  await pool.query(`
    CREATE TABLE agent_containers (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL,
      state TEXT NOT NULL,
      runtime_kind TEXT NOT NULL DEFAULT 'docker',
      update_required BOOLEAN NOT NULL DEFAULT FALSE
    );
    -- OCV5-1019: closeVisibleOrphans / hasLiveRemoteV4Turn JOIN remote_agent_bindings
    -- to guard active remote-native-v4 turns from false orphan closure.
    CREATE TABLE remote_agent_bindings (
      operation_id UUID PRIMARY KEY,
      generation BIGINT NOT NULL DEFAULT 1,
      state TEXT NOT NULL DEFAULT 'running',
      remote_protocol_version INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE admin_audit (
      id BIGSERIAL PRIMARY KEY,
      admin_id BIGINT NOT NULL,
      action TEXT NOT NULL,
      target TEXT,
      before JSONB,
      after JSONB,
      ip INET,
      user_agent TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  // 0267: production SQL selects agent_container_id/runtime_kind; this isolated
  // schema does not apply the full desktop migration chain, so add the columns.
  await pool.query(`
    ALTER TABLE turn_dispatches
      ADD COLUMN IF NOT EXISTS agent_container_id BIGINT REFERENCES agent_containers(id) ON DELETE RESTRICT;
    ALTER TABLE turn_dispatches
      ADD COLUMN IF NOT EXISTS runtime_kind TEXT;
    ALTER TABLE agent_containers
      ADD COLUMN IF NOT EXISTS runtime_kind TEXT NOT NULL DEFAULT 'docker';
    ALTER TABLE chat_projects
      ADD COLUMN IF NOT EXISTS is_research_default BOOLEAN NOT NULL DEFAULT FALSE;
  `);
  await pool.query(await readFile(MIGRATION_0323, { encoding: "utf8" }));
  await pool.query(await readFile(MIGRATION_0350, { encoding: "utf8" }));
  if (existsSync(MIGRATION_0367)) {
    await pool.query(await readFile(MIGRATION_0367, { encoding: "utf8" }));
  }
  // PR-2a/2b: session upsert/delete and dispatch reconciler write authz_revocation_epochs
  // and revoked_action_scopes in-tx. Provide minimal system_action_receipts stub so the
  // production PR-2a migration applies verbatim in this isolated schema.
  await pool.query("CREATE TABLE IF NOT EXISTS system_action_receipts (id BIGSERIAL PRIMARY KEY)");
  await pool.query(await readFile(MIGRATION_PR2A, { encoding: "utf8" }));
  await pool.query(await readFile(MIGRATION_EXECUTION_DEVICE, { encoding: "utf8" }));
  migration0176EscapedNulBackfill = (
    await pool.query<NonNullable<typeof migration0176EscapedNulBackfill>>(
      `SELECT physical_record_count, logical_record_count, record_payload_bytes::text
         FROM client_session_turn_tapes
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
      [nulSessionId, nulUserId, nulTapeId],
    )
  ).rows[0] ?? null;
  // 0167 also alters billing/inbox tables that are intentionally absent from
  // this isolated sessions schema. Mirror its tape column and waiver table so
  // the backend contract still exercises the production SQL shape.
  await pool.query(`
    ALTER TABLE client_session_turn_tapes
      ADD COLUMN waive_reason TEXT
        CHECK (waive_reason IS NULL OR waive_reason IN (
          'idle_timeout', 'no_response', 'platform_authority_expired', 'turn_limit'
        ));
    CREATE TABLE turn_waivers (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL,
      turn_key TEXT NOT NULL CHECK (turn_key ~ '^[0-9a-f]{64}$'),
      reason TEXT NOT NULL CHECK (reason IN (
        'idle_timeout', 'no_response', 'platform_authority_expired', 'turn_limit'
      )),
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'applied')),
      refunded_credits BIGINT NOT NULL DEFAULT 0,
      record_count INTEGER NOT NULL DEFAULT 0,
      inbox_message_id BIGINT,
      applied_at TIMESTAMPTZ,
      UNIQUE (user_id, turn_key),
      CHECK (
        (status = 'pending' AND applied_at IS NULL AND inbox_message_id IS NULL)
        OR
        (status = 'applied' AND applied_at IS NOT NULL AND inbox_message_id IS NOT NULL)
      )
    );
  `);
  // 状态机行(pg_authoritative 须带 source_digest/completed_at,见 0134 CHECK)。
  await pool.query(
    `INSERT INTO sessions_store_migration_state (singleton, authority, generation, cutover_id, source_digest, completed_at)
       VALUES (true, 'pg_authoritative', $1, 'test-cutover', 'test-digest', $2)`,
    [GENERATION, Date.now()],
  );
  resetSessionRows = await prepareSessionRowResetForTest(pool, SCHEMA);
  backend = createPgSessionsBackend(pool, { expectedGeneration: GENERATION });
});

after(async () => {
  if (!pgAvailable) return;
  const admin = new Pool({ connectionString: TEST_DB_URL, max: 1 });
  await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await admin.end();
  await pool.end();
});

beforeEach(async () => {
  if (!pgAvailable) return;
  assert.ok(resetSessionRows, "private session fixture setup must finish before each case");
  // Retry the complete cleanup transaction only for the original 40P01 transient.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await resetSessionRows();
      await pool.query("TRUNCATE authz_revocation_epochs, revoked_action_scopes");
      break;
    } catch (error) {
      if ((error as { code?: string }).code !== "40P01" || attempt === 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
});

// ── helpers ──────────────────────────────────────────────────────────────────
function mkSession(over: Partial<ClientSession> = {}): ClientSession {
  const now = Date.now();
  return {
    id: over.id ?? "s-1",
    userId: over.userId ?? "u-1",
    agentId: over.agentId ?? "main",
    title: over.title ?? "新会话",
    pinned: over.pinned ?? false,
    createdAt: over.createdAt ?? now,
    lastAt: over.lastAt ?? now,
    messages: over.messages ?? [],
    updatedAt: over.updatedAt ?? now,
    ...(over.modelId !== undefined ? { modelId: over.modelId } : {}),
  };
}

function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function buildTape(payload: Record<string, unknown>) {
  const canonical = Buffer.from(JSON.stringify(payload), "utf8");
  const turnKey = payload.turnKey as string;
  const tapeSha256 = sha256(canonical);
  const tapeId = sha256(`test-tape\0${turnKey}`);
  const partCount = Math.ceil(canonical.length / LOSSLESS_TURN_TAPE_PART_BYTES);
  const base = {
    protocolVersion: LOSSLESS_TURN_TAPE_VERSION,
    sessionId: payload.sessionId as string,
    agentId: payload.agentId as string,
    turnIndex: payload.turnIndex as number,
    status: payload.status as "completed" | "interrupted" | "crashed",
    turnKey,
    tapeId,
    tapeSha256,
    totalBytes: canonical.length,
    partCount,
    createdAt: payload.createdAt as number,
    ...(typeof payload.waiveReason === "string"
      ? {
          waiveReason: payload.waiveReason as
            | "idle_timeout"
            | "no_response"
            | "platform_authority_expired"
            | "turn_limit",
        }
      : {}),
  } as const;
  return {
    canonical,
    parts: Array.from({ length: partCount }, (_, partIndex) => {
      const bytes = canonical.subarray(
        partIndex * LOSSLESS_TURN_TAPE_PART_BYTES,
        Math.min(canonical.length, (partIndex + 1) * LOSSLESS_TURN_TAPE_PART_BYTES),
      );
      return {
        request: {
          ...base,
          action: "part" as const,
          partIndex,
          partSha256: sha256(bytes),
          data: bytes.toString("base64"),
        },
        bytes,
      };
    }),
    finalize: { ...base, action: "finalize" as const },
  };
}

const maybe = (name: string, fn: () => Promise<void> | void) =>
  test(name, async (t) => {
    if (!pgAvailable) {
      t.skip("PG 不可用");
      return;
    }
    await fn();
  });

describe("pgSessionsBackend contract", () => {
  maybe("probeSessionsDb 六表列/类型 + generation 一致 → ok", async () => {
    const r = await backend.probeSessionsDb();
    assert.deepEqual(r, { ok: true });
  });

  maybe("probeSessionsDb generation 漂移 → ok:false", async () => {
    const drifted = createPgSessionsBackend(pool, { expectedGeneration: 999 });
    const r = await drifted.probeSessionsDb();
    assert.equal(r.ok, false);
    assert.match((r as { error: string }).error, /generation 漂移/);
  });

  maybe("upsert 新建 → getClientSession 往返一致", async () => {
    const s = mkSession({ messages: [{ id: "m-1", role: "user", text: "hi" }], updatedAt: 1000 });
    assert.equal(await backend.upsertClientSession(s), "applied");
    const got = await backend.getClientSession("s-1", "u-1");
    assert.ok(got);
    assert.equal(got.title, "新会话");
    assert.equal((got.messages as MessageLike[]).length, 1);
    assert.equal((got.messages as MessageLike[])[0].id, "m-1");
  });

  maybe("workspace mode defaults legacy and the authority reader returns exact persisted mode", async () => {
    const sessionId = "s-workspace-mode";
    const userId = "u-workspace-mode";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    assert.equal(await backend.getClientSessionWorkspaceMode(sessionId, userId), "legacy");
    await pool.query(
      "UPDATE client_sessions SET workspace_mode='isolated_v1' WHERE id=$1 AND user_id=$2",
      [sessionId, userId],
    );
    assert.equal(await backend.getClientSessionWorkspaceMode(sessionId, userId), "isolated_v1");
    await assert.rejects(
      pool.query(
        "UPDATE client_sessions SET workspace_mode='unknown' WHERE id=$1 AND user_id=$2",
        [sessionId, userId],
      ),
      /check constraint/i,
    );
    assert.equal(await backend.getClientSessionWorkspaceMode("missing-session", userId), null);
  });

  maybe("0198 changes only fresh session defaults to isolated_v1", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO client_sessions
           (id,user_id,agent_id,title,pinned,created_at,last_at,messages,message_count,updated_at)
         VALUES ('s-workspace-before-0198','u-workspace-0198','main','before',0,1,1,'[]',0,1)`,
      );
      await client.query(await readFile(MIGRATION_0198, { encoding: "utf8" }));
      await client.query(
        `INSERT INTO client_sessions
           (id,user_id,agent_id,title,pinned,created_at,last_at,messages,message_count,updated_at)
         VALUES ('s-workspace-after-0198','u-workspace-0198','main','after',0,2,2,'[]',0,2)`,
      );
      const rows = await client.query<{ id: string; workspace_mode: string }>(
        `SELECT id, workspace_mode
           FROM client_sessions
          WHERE user_id='u-workspace-0198'
          ORDER BY id`,
      );
      assert.deepEqual(rows.rows, [
        { id: "s-workspace-after-0198", workspace_mode: "isolated_v1" },
        { id: "s-workspace-before-0198", workspace_mode: "legacy" },
      ]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  maybe("history revision 匹配才 partial，PUT 缺席删除 bump 并强制 full", async () => {
    const sessionId = "s-history-revision";
    await backend.upsertClientSession(mkSession({
      id: sessionId,
      messages: [
        { id: "hr-1", role: "user", text: "one", ts: 1 },
        { id: "hr-2", role: "user", text: "two", ts: 2 },
      ],
      updatedAt: 1000,
    }));
    let full = await backend.getClientSession(sessionId, "u-1");
    assert.ok(full);
    assert.equal(full.historyRevision, 0);
    assert.equal(full.timelineGeneration, 1);
    const timelineBefore = await backend.readClientTimelinePage(sessionId, "u-1", null, 1);
    assert.ok(timelineBefore?.nextCursor, "two real records must yield one older-page cursor");

    assert.equal((await backend.getClientSessionPartial(sessionId, "u-1", 1))?.isPartial, false);
    assert.equal((await backend.getClientSessionPartial(sessionId, "u-1", 1, {
      sinceHistoryRevision: 99,
    }))?.isPartial, false);
    assert.equal((await backend.getClientSessionPartial(sessionId, "u-1", 1, {
      sinceHistoryRevision: 0,
    }))?.isPartial, true);

    assert.equal(await backend.upsertClientSession({
      ...full,
      messages: (full.messages as MessageLike[]).filter((message) => message.id !== "hr-2"),
      updatedAt: full.updatedAt,
    }, full.updatedAt), "applied");
    const repaired = await backend.getClientSessionPartial(sessionId, "u-1", 2, {
      sinceHistoryRevision: 0,
    });
    assert.ok(repaired);
    assert.equal(repaired.isPartial, false);
    assert.equal(repaired.historyRevision, 1);
    assert.deepEqual((repaired.messages as MessageLike[]).map((message) => message.id), ["hr-1"]);
    await assert.rejects(
      backend.readClientTimelinePage(sessionId, "u-1", timelineBefore!.nextCursor, 1),
      { name: "ClientTimelineCursorStaleError" },
    );

    full = await backend.getClientSession(sessionId, "u-1");
    assert.equal(full?.historyRevision, 1);
    assert.equal(full?.timelineGeneration, 2);
  });

  maybe("timeline detail metadata and latest page share one repeatable-read snapshot", async () => {
    const sessionId = "s-timeline-snapshot";
    const userId = "u-timeline-snapshot";
    await backend.upsertClientSession(mkSession({
      id: sessionId,
      userId,
      messages: [{ id: "snapshot-a", role: "user", text: "A", ts: 1 }],
      updatedAt: 100,
    }));

    const appendBetweenDetailAndPage = async (id: string, text: string) => {
      const current = (
        await pool.query<{ messages: string; next_seq: number; updated_at: string }>(
          "SELECT messages,next_seq,updated_at::text FROM client_sessions WHERE id=$1 AND user_id=$2",
          [sessionId, userId],
        )
      ).rows[0]!;
      const messages = JSON.parse(current.messages) as MessageLike[];
      const seq = current.next_seq;
      messages.push({
        id,
        role: "user",
        text,
        ts: seq,
        _source: "server",
        _seq: seq,
        _orderSeq: seq,
      });
      await pool.query(
        `UPDATE client_sessions
            SET messages=$3,message_count=$4,next_seq=$5,last_at=$6,
                updated_at=updated_at+10,history_revision=history_revision+1,
                timeline_generation=timeline_generation+1
          WHERE id=$1 AND user_id=$2`,
        [sessionId, userId, JSON.stringify(messages), messages.length, seq + 1, seq],
      );
    };

    const backendWithInterleave = (interleave: () => Promise<void>): PgSessionsBackend => {
      let fired = false;
      const proxyPool = {
        query: (...args: unknown[]) => (pool.query as (...queryArgs: unknown[]) => unknown)(...args),
        connect: async () => {
          const client = await pool.connect();
          const query = client.query.bind(client) as (...queryArgs: unknown[]) => Promise<unknown>;
          return new Proxy(client, {
            get(target, property, receiver) {
              if (property === "query") {
                return async (...args: unknown[]) => {
                  const result = await query(...args);
                  const first = args[0] as string | { text?: string } | undefined;
                  const sql = typeof first === "string" ? first : first?.text ?? "";
                  if (!fired && /SELECT\s+cs\.id,\s*cs\.user_id/i.test(sql)) {
                    fired = true;
                    await interleave();
                  }
                  return result;
                };
              }
              const value = Reflect.get(target, property, receiver) as unknown;
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
        },
      };
      return createPgSessionsBackend(proxyPool as unknown as Pool, {
        expectedGeneration: GENERATION,
      });
    };

    const first = await backendWithInterleave(
      () => appendBetweenDetailAndPage("snapshot-b", "B"),
    ).getClientSession(sessionId, userId, { view: "timeline" });
    assert.ok(first);
    assert.equal(first.timelineGeneration, 1);
    assert.deepEqual((first.messages as MessageLike[]).map((message) => message.id), ["snapshot-a"]);

    const current = await backend.getClientSession(sessionId, userId, { view: "timeline" });
    assert.ok(current);
    assert.equal(current.timelineGeneration, 2);
    assert.ok(current.updatedAt > first.updatedAt);
    assert.deepEqual((current.messages as MessageLike[]).map((message) => message.id), [
      "snapshot-a", "snapshot-b",
    ]);

    const partial = await backendWithInterleave(
      () => appendBetweenDetailAndPage("snapshot-c", "C"),
    ).getClientSessionPartial(sessionId, userId, 0, { view: "timeline" });
    assert.ok(partial);
    assert.equal(partial.timelineGeneration, 2);
    assert.equal(partial.updatedAt, current.updatedAt);
    assert.deepEqual((partial.messages as MessageLike[]).map((message) => message.id), [
      "snapshot-a", "snapshot-b",
    ]);

    const latest = await backend.getClientSession(sessionId, userId, { view: "timeline" });
    assert.equal(latest?.timelineGeneration, 3);
    assert.ok((latest?.updatedAt ?? 0) > partial.updatedAt);
    assert.deepEqual((latest!.messages as MessageLike[]).map((message) => message.id), [
      "snapshot-a", "snapshot-b", "snapshot-c",
    ]);
  });

  maybe("classifyClientSessions 批量区分 active/deleted/missing 并保序", async () => {
    await backend.upsertClientSession(mkSession({ id: "s-live", userId: "u-1" }));
    await backend.upsertClientSession(mkSession({ id: "s-deleted", userId: "u-1" }));
    await backend.deleteClientSession("s-deleted", "u-1");
    assert.deepEqual(await backend.classifyClientSessions([
      { sessionId: "s-live", userId: "u-1" },
      { sessionId: "s-deleted", userId: "u-1" },
      { sessionId: "s-missing", userId: "u-1" },
      { sessionId: "s-live", userId: "other-user" },
    ]), [
      { sessionId: "s-live", userId: "u-1", state: "active" },
      { sessionId: "s-deleted", userId: "u-1", state: "deleted" },
      { sessionId: "s-missing", userId: "u-1", state: "missing" },
      { sessionId: "s-live", userId: "other-user", state: "missing" },
    ]);
  });

  maybe("upsert stale(baseSyncedAt 落后)→ rejected_stale", async () => {
    await backend.upsertClientSession(mkSession({ updatedAt: 5000 }));
    // baseSyncedAt=1000 < 现有 updated_at(5000) → 拒。
    const r = await backend.upsertClientSession(mkSession({ title: "改", updatedAt: 6000 }), 1000);
    assert.equal(r, "rejected_stale");
    const got = await backend.getClientSession("s-1", "u-1");
    assert.equal(got?.title, "新会话");
  });

  maybe("appendServerAuthoredMessage 幂等 + session_not_found/deleted", async () => {
    assert.deepEqual(
      await backend.appendServerAuthoredMessage("nope", "u-1", { id: "x", role: "assistant", text: "a" }),
      { applied: false, reason: "session_not_found" },
    );
    await backend.upsertClientSession(mkSession());
    assert.deepEqual(await backend.appendServerAuthoredMessage("s-1", "u-1", { id: "a1", role: "assistant", text: "hi" }), {
      applied: true,
    });
    // 重放同 id → already_exists
    assert.deepEqual(await backend.appendServerAuthoredMessage("s-1", "u-1", { id: "a1", role: "assistant", text: "hi" }), {
      applied: false,
      reason: "already_exists",
    });
    // 软删后 → session_deleted
    await backend.deleteClientSession("s-1", "u-1");
    assert.deepEqual(await backend.appendServerAuthoredMessage("s-1", "u-1", { id: "a2", role: "assistant", text: "y" }), {
      applied: false,
      reason: "session_deleted",
    });
  });

  maybe("server append 去重 phantom 行会推进 history revision", async () => {
    const sessionId = "s-history-phantom";
    await backend.upsertClientSession(mkSession({
      id: sessionId,
      messages: [
        { id: "hp-user", role: "user", text: "q", ts: 1 },
        { id: "hp-local", role: "assistant", text: "partial", ts: 2 },
      ],
    }));
    const before = await backend.getClientSession(sessionId, "u-1");
    assert.ok(before);
    assert.deepEqual(await backend.appendServerAuthoredMessage(sessionId, "u-1", {
      id: "hp-server", role: "assistant", text: "complete", ts: 3,
    }), { applied: true });
    const repaired = await backend.getClientSessionPartial(sessionId, "u-1", 2, {
      sinceHistoryRevision: before.historyRevision,
    });
    assert.ok(repaired);
    assert.equal(repaired.isPartial, false);
    assert.equal(repaired.historyRevision, (before.historyRevision ?? 0) + 1);
    assert.deepEqual((repaired.messages as MessageLike[]).map((message) => message.id), [
      "hp-user", "hp-server",
    ]);
  });

  maybe("逻辑版本单调:rename 严格递增,stale PUT 不倒退", async () => {
    await backend.upsertClientSession(mkSession({ updatedAt: 1000 }));
    const r1 = await backend.renameClientSession("s-1", "u-1", "t1");
    const r2 = await backend.renameClientSession("s-1", "u-1", "t2");
    const r3 = await backend.renameClientSession("s-1", "u-1", "t3");
    assert.ok(r1.ok && r2.ok && r3.ok);
    assert.ok(r2.updatedAt > r1.updatedAt, `${r2.updatedAt} > ${r1.updatedAt}`);
    assert.ok(r3.updatedAt > r2.updatedAt, `${r3.updatedAt} > ${r2.updatedAt}`);
  });

  maybe("model_id(会话级模型选择):PUT 建行携带/未携带 COALESCE 保留/setClientSessionModel 单调", async () => {
    // 建行携带 → 全读路径回带
    await backend.upsertClientSession(mkSession({ modelId: "kimi-k3" }));
    const got = await backend.getClientSession("s-1", "u-1");
    assert.equal(got?.modelId, "kimi-k3");
    assert.equal((await backend.listClientSessions("u-1")).sessions.find((s) => s.id === "s-1")?.modelId, "kimi-k3");
    assert.equal((await backend.getClientSessionPartial("s-1", "u-1", 0))?.modelId, "kimi-k3");

    // 全量 PUT 未携带 → COALESCE 保留(SQLite 侧同语义,见 storage sessionsClientModel.test)
    const r = await backend.upsertClientSession(mkSession({ updatedAt: got!.updatedAt }), got!.updatedAt);
    assert.equal(r, "applied");
    assert.equal((await backend.getClientSession("s-1", "u-1"))?.modelId, "kimi-k3");

    // setClientSessionModel:落值 + 逻辑版本严格递增;缺行 ok:false
    const m1 = await backend.setClientSessionModel("s-1", "u-1", "glm-5.2");
    const m2 = await backend.setClientSessionModel("s-1", "u-1", "gpt-5.5");
    assert.ok(m1.ok && m2.ok);
    assert.ok(m2.updatedAt > m1.updatedAt, `${m2.updatedAt} > ${m1.updatedAt}`);
    assert.equal((await backend.getClientSession("s-1", "u-1"))?.modelId, "gpt-5.5");
    assert.equal((await backend.setClientSessionModel("s-nope", "u-1", "kimi-k3")).ok, false);
    // 从未选择的会话:键缺席(缺席=未表态,前端回落 default_model)
    await backend.upsertClientSession(mkSession({ id: "s-nomodel" }));
    const none = await backend.getClientSession("s-nomodel", "u-1");
    assert.ok(none);
    assert.equal("modelId" in none!, false);
  });

  maybe("list/search 遇到 JSON 字符串内 escaped NUL 时按单行降级，不拖垮整个侧栏", async () => {
    const sessionId = "s-escaped-nul";
    await backend.upsertClientSession(mkSession({
      id: sessionId,
      messages: [{ id: "nul-1", role: "tool", text: "prefix\u0000needle", ts: 1 }],
    }));

    // OCV5-824 预计算 last_preview 在写入时已清洗 U+0000，list 直接返回干净预览且不 500；
    const listedPrecomputed = await backend.listClientSessions("u-1");
    const metaPrecomputed = listedPrecomputed.sessions.find((session) => session.id === sessionId);
    assert.ok(metaPrecomputed, "含 NUL 的预计算行不能让 /api/sessions/list 整体 500");
    assert.equal(metaPrecomputed.lastMessagePreview, "prefixneedle");

    // 模拟 0346/0350 之前的旧行（last_preview IS NULL），验证 SQL fallback 仍按单行降级不拖垮侧栏。
    await pool.query("UPDATE client_sessions SET last_preview = NULL WHERE id = $1 AND user_id = $2", [
      sessionId,
      "u-1",
    ]);
    const listedLegacy = await backend.listClientSessions("u-1");
    const metaLegacy = listedLegacy.sessions.find((session) => session.id === sessionId);
    assert.ok(metaLegacy, "坏预览只能降级本行，不能让 /api/sessions/list 整体 500");
    assert.equal(metaLegacy.lastMessagePreview, undefined);

    const searched = await backend.searchClientSessions("u-1", { q: "needle" });
    assert.ok(searched.results.some((result) => result.sessionId === sessionId));
  });

  maybe("chat_projects CRUD + 删项目只解绑会话 + list 派生 runState", async () => {
    await backend.upsertClientSession(mkSession({ id: "s-proj-1" }));
    const instructions = "规".repeat(12_000);
    const created = await backend.createChatProject("u-1", { name: "  工作  ", color: "blue", instructions });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    assert.equal(created.project.name, "工作");
    assert.equal(created.project.color, "blue");
    assert.equal(created.project.sessionCount, 0);

    assert.equal(created.project.instructions, instructions);
    const other = await backend.updateChatProject("u-other", created.project.id, { name: "hack" });
    assert.equal(other.ok, false);
    if (!other.ok) assert.equal(other.error, "not_found");

    const patched = await backend.patchClientSessionMeta("s-proj-1", "u-1", {
      projectId: created.project.id,
      pinned: true,
    });
    assert.equal(patched.ok, true);
    assert.equal(await backend.getSessionProjectInstructions("s-proj-1"), instructions);
    const edited = `${"新".repeat(11_998)}末尾`;
    assert.ok((await backend.updateChatProject("u-1", created.project.id, { instructions: edited })).ok);
    const rejected = await backend.updateChatProject("u-1", created.project.id, { instructions: `${edited}多` });
    assert.deepEqual(rejected, { ok: false, error: "invalid_instructions" });
    assert.equal(await backend.getSessionProjectInstructions("s-proj-1"), edited);
    const listed = await backend.listChatProjects("u-1");
    assert.equal(listed.find((p) => p.id === created.project.id)?.sessionCount, 1);

    const meta = (await backend.listClientSessions("u-1")).sessions.find((s) => s.id === "s-proj-1");
    assert.equal(meta?.projectId, created.project.id);
    assert.equal(meta?.pinned, true);
    assert.equal(meta?.runState, "idle");
    assert.equal(meta?.lastOutcome, null);

    const missingProj = await backend.patchClientSessionMeta("s-proj-1", "u-1", { projectId: "no-such-project-id" });
    assert.equal(missingProj.ok, false);
    if (!missingProj.ok) assert.equal(missingProj.error, "project_not_found");

    const del = await backend.deleteChatProject("u-1", created.project.id);
    assert.equal(del.ok, true);
    const after = await backend.getClientSession("s-proj-1", "u-1");
    assert.ok(after, "删除项目不得级联删会话");
    const meta2 = (await backend.listClientSessions("u-1")).sessions.find((s) => s.id === "s-proj-1");
    assert.equal(meta2?.projectId, null);
    assert.equal((await backend.listChatProjects("u-1")).length, 0);
  });

  maybe("appendForRequest 先到 → map 记录 + 幂等 already_exists", async () => {
    await backend.upsertClientSession(mkSession());
    assert.deepEqual(await backend.appendServerAuthoredMessageForRequest("req-1", "s-1", "u-1", { id: "srv-1", role: "assistant", text: "hello" } as MessageLike & { id: string }), {
      applied: true,
    });
    const map = await pool.query("SELECT session_id, msg_id FROM server_authored_request_map WHERE request_id=$1 AND user_id=$2", ["req-1", "u-1"]);
    assert.equal(map.rows[0].session_id, "s-1");
    assert.equal(map.rows[0].msg_id, "srv-1");
    // 重放 → already_exists(幂等)+ 回带现有 _seq(durable dispatch admit 复用 anchor)
    assert.deepEqual(await backend.appendServerAuthoredMessageForRequest("req-1", "s-1", "u-1", { id: "srv-1", role: "assistant", text: "hello" } as MessageLike & { id: string }), {
      applied: false,
      reason: "already_exists",
      seq: 1,
    });
  });

  maybe("appendForRequest 拒绝重映射(map 已存在但 msgId 不一致)→ fail-closed", async () => {
    await backend.upsertClientSession(mkSession());
    await backend.appendServerAuthoredMessageForRequest("req-r", "s-1", "u-1", { id: "srv-a", role: "assistant" } as MessageLike & { id: string });
    // 同 requestId 复用到不同 msgId → 抛错。MAJOR-1 后 SQLite 侧同样 fail-closed(双 backend 对齐,
    // 见 storage usageAggregation.test.ts「不可重映射」),此处为 PG 侧对齐断言。
    await assert.rejects(
      () => backend.appendServerAuthoredMessageForRequest("req-r", "s-1", "u-1", { id: "srv-b", role: "assistant" } as MessageLike & { id: string }),
      /拒绝重映射/,
    );
  });

  maybe("appendCostCredits hit → patch;miss → pending;idempotent → noop", async () => {
    await backend.upsertClientSession(mkSession());
    // 先写消息 + map
    await backend.appendServerAuthoredMessageForRequest("req-c", "s-1", "u-1", { id: "srv-c", role: "assistant", text: "x" } as MessageLike & { id: string });
    assert.deepEqual(await backend.appendCostCredits("req-c", "u-1", "700"), { applied: "patched" });
    // 幂等重放 → noop
    assert.deepEqual(await backend.appendCostCredits("req-c", "u-1", "700"), { applied: "noop" });
    const got = await backend.getClientSession("s-1", "u-1");
    const msg = (got!.messages as MessageLike[]).find((m) => m.id === "srv-c") as MessageLike & { usage?: Record<string, unknown> };
    assert.equal(msg.usage?.costCredits, "700");
    // map miss → park pending
    assert.deepEqual(await backend.appendCostCredits("req-none", "u-1", "42"), { applied: "pending" });
    const pend = await pool.query("SELECT cost_credits FROM pending_usage_patches WHERE request_id=$1 AND user_id=$2", ["req-none", "u-1"]);
    assert.equal(pend.rows[0].cost_credits, "42");
  });

  maybe("双 miss 收敛 · 顺序A(cost 先 park,append 后 drain)", async () => {
    await backend.upsertClientSession(mkSession());
    assert.deepEqual(await backend.appendCostCredits("req-A", "u-1", "300"), { applied: "pending" });
    assert.deepEqual(await backend.appendServerAuthoredMessageForRequest("req-A", "s-1", "u-1", { id: "srv-A", role: "assistant" } as MessageLike & { id: string }), { applied: true });
    // 收敛:map 有、pending 空、成本已 patch 进消息
    const map = await pool.query("SELECT 1 FROM server_authored_request_map WHERE request_id=$1 AND user_id=$2", ["req-A", "u-1"]);
    assert.equal(map.rowCount, 1);
    const pend = await pool.query("SELECT 1 FROM pending_usage_patches WHERE request_id=$1", ["req-A"]);
    assert.equal(pend.rowCount, 0);
    const got = await backend.getClientSession("s-1", "u-1");
    const msg = (got!.messages as MessageLike[]).find((m) => m.id === "srv-A") as MessageLike & { usage?: Record<string, unknown> };
    assert.equal(msg.usage?.costCredits, "300");
  });

  maybe("双 miss 收敛 · 顺序B(append 先,cost 后 hit patch)", async () => {
    await backend.upsertClientSession(mkSession());
    assert.deepEqual(await backend.appendServerAuthoredMessageForRequest("req-B", "s-1", "u-1", { id: "srv-B", role: "assistant" } as MessageLike & { id: string }), { applied: true });
    assert.deepEqual(await backend.appendCostCredits("req-B", "u-1", "301"), { applied: "patched" });
    const pend = await pool.query("SELECT 1 FROM pending_usage_patches WHERE request_id=$1", ["req-B"]);
    assert.equal(pend.rowCount, 0);
    const got = await backend.getClientSession("s-1", "u-1");
    const msg = (got!.messages as MessageLike[]).find((m) => m.id === "srv-B") as MessageLike & { usage?: Record<string, unknown> };
    assert.equal(msg.usage?.costCredits, "301");
  });

  maybe("drainDelegateCostForClientSession 按父客户端会话归并 + delegates 明细", async () => {
    await backend.upsertClientSession(mkSession({ id: "leader", userId: "u-1" }));
    // 队长助手行落库
    await backend.appendServerAuthoredMessage("leader", "u-1", { id: "srv-leader", role: "assistant", text: "team" });
    // 两笔委派成本 park(parent_session_id=leader)
    await backend.appendCostCredits("d1", "u-1", "100", "agentSess1", "leader", "agentA");
    await backend.appendCostCredits("d2", "u-1", "250", "agentSess2", "leader", "agentB");
    const res = await backend.drainDelegateCostForClientSession("leader", "u-1", "srv-leader");
    assert.equal(res.merged, "350");
    assert.equal(res.drained, 2);
    assert.deepEqual(res.delegates, [
      { agentId: "agentA", costCredits: "100" },
      { agentId: "agentB", costCredits: "250" },
    ]);
    // pending 已排空
    const pend = await pool.query("SELECT 1 FROM pending_usage_patches WHERE parent_session_id=$1", ["leader"]);
    assert.equal(pend.rowCount, 0);
    // 无委派成本时零副作用
    const res2 = await backend.drainDelegateCostForClientSession("leader", "u-1", "srv-leader");
    assert.deepEqual(res2, { merged: "0", drained: 0 });
  });

  maybe("删除级联:软删清归档 chunk/id + delegate pending", async () => {
    // 造归档:大 blob 触发 spill
    const big = "x".repeat(40 * 1024);
    const msgs: MessageLike[] = [];
    for (let i = 0; i < 80; i++) msgs.push({ id: `m-${i}`, role: "user", text: big });
    await backend.upsertClientSession(mkSession({ id: "s-del", messages: msgs, updatedAt: 1 }));
    const before = await backend.getClientSession("s-del", "u-1");
    assert.ok((before!.archivedCount ?? 0) > 0, "应触发 spill 产生归档");
    // 一笔指向该会话的 delegate pending
    await backend.appendCostCredits("dx", "u-1", "5", "as", "s-del", "aX");
    assert.equal(await backend.deleteClientSession("s-del", "u-1"), true);
    for (const t of ["client_session_archive_chunks", "client_session_archived_ids"]) {
      const r = await pool.query(`SELECT 1 FROM ${t} WHERE session_id=$1`, ["s-del"]);
      assert.equal(r.rowCount, 0, `${t} 应被级联清空`);
    }
    const pend = await pool.query("SELECT 1 FROM pending_usage_patches WHERE parent_session_id=$1", ["s-del"]);
    assert.equal(pend.rowCount, 0, "delegate pending 应级联清");
  });

  // 回归:归档会话的**首页** timeline 读取曾因缺 bigint cast 而 500。
  //
  // 首页没有 cursor → `beforeOrderSeq = Number.MAX_SAFE_INTEGER`(9007199254740991),
  // 它被绑进 `WHERE first_seq < $3`,而 `client_session_archive_chunks.first_seq` 是
  // **integer** → PG 报 22003 integer out of range。紧邻那行的 `last_seq < $4::bigint`
  // 有 cast,`$3` 漏了。
  //
  // 为什么既有的 spill 用例照样绿:归档循环的进入条件是 `deduped.size <= maxCandidates`,
  // 它们用 limit=10,热行就已经填满,压根不读归档。真正会踩到的是**热行不足以填满一页
  // 的归档会话**——也就是内容大半已 spill、热行只剩少量 anchor 的长会话首次打开,
  // 用户看到的就是"长会话打不开"。所以这条用例刻意把 limit 开到远大于热行数。
  maybe("归档会话首页 timeline 不因 MAX_SAFE_INTEGER 游标而炸(22003 回归)", async () => {
    const big = "z".repeat(40 * 1024);
    const msgs: MessageLike[] = [];
    for (let i = 0; i < 90; i++) msgs.push({ id: `ov-${i}`, role: "user", text: big });
    await backend.upsertClientSession(mkSession({ id: "s-ovf", messages: msgs, updatedAt: 1 }));

    const got = await backend.getClientSession("s-ovf", "u-1");
    assert.ok((got!.archivedCount ?? 0) > 0, "前置:必须真的产生归档,否则这条用例什么都没测");
    const through = await pool.query<{ v: string }>(
      "SELECT archived_through_seq::text AS v FROM client_sessions WHERE id=$1 AND user_id=$2",
      ["s-ovf", "u-1"],
    );
    assert.ok(
      Number(through.rows[0]?.v ?? 0) > 0,
      "前置:archived_through_seq 必须 > 0,否则归档循环根本不会进入(那样这条用例是空断言)",
    );

    // limit 远大于热行数 → 必须下潜到归档 chunk,也就必然把首页游标绑进 first_seq。
    const firstPage = await backend.readClientTimelinePage("s-ovf", "u-1", null, 500);
    assert.ok(firstPage, "归档会话首页必须能读出来(修复前这里抛 22003 → GET /api/sessions/:id 500)");
    assert.ok(
      (firstPage!.messages?.length ?? 0) > 0,
      "首页必须真的带回记录,不能靠空结果蒙混过关(修复只是让查询不再抛,不代表读得回来)",
    );
  });

  maybe("readArchivedMessages 分页(升序 + hasMore + 游标)", async () => {
    const big = "y".repeat(40 * 1024);
    const msgs: MessageLike[] = [];
    for (let i = 0; i < 90; i++) msgs.push({ id: `a-${i}`, role: "user", text: big });
    await backend.upsertClientSession(mkSession({ id: "s-arch", messages: msgs, updatedAt: 1 }));
    const got = await backend.getClientSession("s-arch", "u-1");
    const archived = got!.archivedCount ?? 0;
    assert.ok(archived > 0);
    const timelinePage = await backend.readClientTimelinePage("s-arch", "u-1", null, 10);
    assert.ok(timelinePage?.nextCursor);
    const timelineGeneration = timelinePage!.timelineGeneration;
    assert.deepEqual(await backend.appendServerAuthoredMessage("s-arch", "u-1", {
      id: "a-new", role: "assistant", text: big,
    }), { applied: true });
    assert.ok(
      ((await backend.getClientSession("s-arch", "u-1"))?.archivedCount ?? 0) > archived,
      "the append must move another immutable hot prefix into archive storage",
    );
    const afterSpill = await backend.readClientTimelinePage(
      "s-arch", "u-1", timelinePage!.nextCursor, 10,
    );
    assert.equal(afterSpill?.timelineGeneration, timelineGeneration,
      "hot-to-archive movement must not invalidate an immutable timeline cursor");
    const page1 = await backend.readArchivedMessages("s-arch", "u-1", 0, 10);
    assert.ok(page1.messages.length <= 10);
    // 升序
    for (let i = 1; i < page1.messages.length; i++) {
      assert.ok((page1.messages[i]._seq as number) > (page1.messages[i - 1]._seq as number));
    }
    if (page1.hasMore) {
      assert.ok(page1.oldestSeq !== null);
      const page2 = await backend.readArchivedMessages("s-arch", "u-1", page1.oldestSeq!, 10);
      // 严格更早,不重叠
      if (page2.messages.length) {
        assert.ok((page2.messages[page2.messages.length - 1]._seq as number) < page1.oldestSeq!);
      }
    }
  });

  maybe("detail/partial 的 archivedCount 以 chunk.message_count 实际合计收口", async () => {
    const big = "z".repeat(40 * 1024);
    const messages = Array.from({ length: 90 }, (_, i): MessageLike => ({
      id: `drift-${i}`, role: "user", text: big,
    }));
    await backend.upsertClientSession(mkSession({ id: "s-arch-drift", messages, updatedAt: 1 }));
    const actual = Number((await pool.query<{ n: string }>(
      `SELECT COALESCE(SUM(message_count),0)::text AS n
         FROM client_session_archive_chunks WHERE session_id=$1 AND user_id=$2`,
      ["s-arch-drift", "u-1"],
    )).rows[0]!.n);
    assert.ok(actual > 0, "测试前提:已产生 archive chunks");
    await pool.query(
      "UPDATE client_sessions SET archived_count=$3 WHERE id=$1 AND user_id=$2",
      ["s-arch-drift", "u-1", actual + 5],
    );
    const detail = await backend.getClientSession("s-arch-drift", "u-1");
    const partial = await backend.getClientSessionPartial("s-arch-drift", "u-1", 0);
    assert.equal(detail!.archivedCount, actual, "detail 不透传漂移的缓存计数");
    assert.equal(partial!.archivedCount, actual, "partial 不透传漂移的缓存计数");
    assert.equal(partial!.totalMessageCount, partial!.messages.length + actual);

    await backend.upsertClientSession(mkSession({ id: "s-arch-zero", userId: "u-1" }));
    await pool.query(
      "UPDATE client_sessions SET archived_count=3 WHERE id=$1 AND user_id=$2",
      ["s-arch-zero", "u-1"],
    );
    assert.equal((await backend.getClientSession("s-arch-zero", "u-1"))!.archivedCount, 0,
      "零 chunk 时实际归档数为 0");
  });

  maybe("wechat CRUD + 账号唯一冲突 → WechatAccountAlreadyBoundError", async () => {
    await backend.upsertWechatBinding({ userId: "u-1", accountId: "acc-1", loginUserId: "L1", botToken: "tok1" });
    const b = await backend.getWechatBindingByUserId("u-1");
    assert.equal(b?.accountId, "acc-1");
    assert.equal(b?.status, "active");
    // 另一个 user 绑同一 account → 冲突
    await assert.rejects(
      () => backend.upsertWechatBinding({ userId: "u-2", accountId: "acc-1", loginUserId: "L2", botToken: "tok2" }),
      /wechat account already bound/,
    );
    // cursor / status 更新
    await backend.updateWechatBindingCursor("u-1", "buf-x", { k: "v" });
    await backend.updateWechatBindingStatus("u-1", "disabled");
    const b2 = await backend.getWechatBindingByUserId("u-1");
    assert.equal(b2?.getUpdatesBuf, "buf-x");
    assert.equal(b2?.status, "disabled");
    assert.equal((await backend.listActiveWechatBindings()).length, 0);
    assert.equal((await backend.listAllWechatBindings()).length, 1);
    await backend.deleteWechatBinding("u-1");
    assert.equal(await backend.getWechatBindingByUserId("u-1"), null);
  });

  maybe("sweepUsageAggregationGc:老化计数 + 过期硬删", async () => {
    await backend.upsertClientSession(mkSession());
    // 一条 2h 前 park 的 pending(created_at 手动写老)
    const twoHAgo = Date.now() - 2 * 60 * 60_000;
    await pool.query(
      "INSERT INTO pending_usage_patches (request_id, user_id, cost_credits, created_at) VALUES ($1,$2,$3,$4)",
      ["old", "u-1", "1", twoHAgo],
    );
    // 一条 8d 前的 map
    const eightDAgo = Date.now() - 8 * 24 * 60 * 60_000;
    await pool.query(
      "INSERT INTO server_authored_request_map (request_id, user_id, session_id, msg_id, written_at) VALUES ($1,$2,$3,$4,$5)",
      ["oldmap", "u-1", "s-1", "m", eightDAgo],
    );
    const stats = await backend.sweepUsageAggregationGc();
    assert.equal(stats.pendingAging, 1); // 2h 在 [1h,24h) 老化窗
    assert.equal(stats.mapExpired, 1);
  });

  maybe("BLOCKER-1 首建服务端时钟下限:updatedAt=0 首建 → 第二个 baseSyncedAt=0 upsert rejected_stale", async () => {
    const before = Date.now();
    assert.equal(await backend.upsertClientSession(mkSession({ id: "s-b1", updatedAt: 0 })), "applied");
    const got = await backend.getClientSession("s-b1", "u-1");
    assert.ok(got!.updatedAt >= before, `首建 updated_at(${got!.updatedAt}) 应 ≥ 服务端 now(${before})`);
    // 第二个 baseSyncedAt=0 的 upsert:existing.updated_at(≈now) > 0 → rejected_stale。
    // 修前:首建存客户端 0,此处 0<=0 会被误 applied = 双写击穿(BLOCKER-1 正是修这个)。
    const r = await backend.upsertClientSession(mkSession({ id: "s-b1", title: "改", updatedAt: 0 }), 0);
    assert.equal(r, "rejected_stale");
  });

  maybe("MAJOR-2 软删会话 late-cost:map-hit 但会话已软删 → noop 不 park", async () => {
    await backend.upsertClientSession(mkSession({ id: "s-late", userId: "u-1" }));
    await backend.appendServerAuthoredMessageForRequest("req-late", "s-late", "u-1", {
      id: "srv-late",
      role: "assistant",
    } as MessageLike & { id: string });
    // 软删会话(map 仍在,未过 7d GC)。
    assert.equal(await backend.deleteClientSession("s-late", "u-1"), true);
    // late-cost 到达:map-hit 但会话已软删 → noop(不 park,防永不 drain 的孤儿 pending)。
    assert.deepEqual(await backend.appendCostCredits("req-late", "u-1", "42"), { applied: "noop" });
    const pend = await pool.query("SELECT 1 FROM pending_usage_patches WHERE request_id=$1 AND user_id=$2", ["req-late", "u-1"]);
    assert.equal(pend.rowCount, 0, "软删会话 late-cost 不应 park pending");
  });
});

describe("pgSessionsBackend lossless turn tape", () => {
  maybe("authorized recovery atomically replaces the source anchor while preserving source billing", async () => {
    const sessionId = "s-tape-recovery";
    const userId = "c:241";
    const createdAt = 1_784_394_447_612;
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));

    const source = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 1,
      status: "crashed",
      turnKey: "1".repeat(64),
      text: "synthetic crash placeholder",
      createdAt,
    });
    const sourceDispatchId = randomUUID();
    await pool.query(
      `INSERT INTO turn_dispatches
         (dispatch_id,user_id,session_id,client_message_id,agent_id,model,request_hash,
          billing_request_id,status,owner_id,lease_until)
       VALUES ($1,241,$2,'recovery-source-message','main','gpt-5.6-sol',$3,$4,
               'admitted','recovery-test',NOW() + INTERVAL '1 minute')`,
      [sourceDispatchId, sessionId, "a".repeat(64), `recovery-billing-${sourceDispatchId}`],
    );
    for (const part of source.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes, {
        dispatchId: sourceDispatchId,
        attemptNo: 1,
      });
    }
    const sourceFinalize = { ...source.finalize, dispatchId: sourceDispatchId, attemptNo: 1 };
    assert.equal((await backend.finalizeLosslessTurnTape(userId, sourceFinalize)).applied, "finalized");
    const sourceHeader = (
      await pool.query<{ billing_anchor_id: string }>(
        `SELECT billing_anchor_id FROM client_session_turn_tapes
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
        [sessionId, userId, source.finalize.tapeId],
      )
    ).rows[0]!;
    await pool.query(
      `INSERT INTO turn_tape_cost_components
         (request_id,user_id,session_id,tape_id,billing_anchor_id,cost_credits,delegate_agent_id,updated_at)
       VALUES
         ('recovery-root',$1,$2,$3,$4,'9',NULL,1),
         ('recovery-delegate',$1,$2,$3,$4,'3','reviewer',1)`,
      [userId, sessionId, source.finalize.tapeId, sourceHeader.billing_anchor_id],
    );

    const recovery = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 1,
      status: "completed",
      turnKey: "2".repeat(64),
      text: "the recovered complete answer",
      usage: {
        costCredits: "12",
        delegates: [{ agentId: "reviewer", costCredits: "3" }],
      },
      createdAt,
    });
    for (const part of recovery.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }
    // Force the exact race where finalize's unlocked hint sees no link, then
    // authorization commits while finalize waits on its first turn lock.
    const blocker = await pool.connect();
    const recoveryLockKey = `oc_sarm:${userId}:turn:${recovery.finalize.turnKey}`;
    await blocker.query("SELECT pg_advisory_lock(hashtextextended($1,0))", [recoveryLockKey]);
    const finalize = backend.finalizeLosslessTurnTape(userId, recovery.finalize);
    try {
      let waiting = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        waiting = (await pool.query<{ waiting: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM pg_locks
              WHERE locktype='advisory' AND granted=FALSE
           ) AS waiting`,
        )).rows[0]?.waiting ?? false;
        if (waiting) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(waiting, true, "finalize must reach the no-hint single-lock path");
      await pool.query(
        `INSERT INTO turn_tape_recovery_links
           (session_id,user_id,source_tape_id,recovery_tape_id,
            source_tape_sha256,recovery_tape_sha256,source_turn_key,recovery_turn_key,
            authorized_by,reason,created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,'held_retry_conflict',1)`,
        [
          sessionId,
          userId,
          source.finalize.tapeId,
          recovery.finalize.tapeId,
          source.finalize.tapeSha256,
          recovery.finalize.tapeSha256,
          source.finalize.turnKey,
          recovery.finalize.turnKey,
        ],
      );
    } finally {
      await blocker.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [recoveryLockKey]);
      blocker.release();
    }

    assert.deepEqual(await finalize, {
      applied: "finalized",
      recordCount: 1,
      engineBillings: [],
    });
    const costs = await pool.query<{
      tape_id: string;
      count: string;
      credits: string;
    }>(
      `SELECT tape_id,COUNT(*)::text AS count,SUM(cost_credits)::text AS credits
         FROM turn_tape_cost_components WHERE session_id=$1 AND user_id=$2
        GROUP BY tape_id`,
      [sessionId, userId],
    );
    assert.deepEqual(costs.rows, [{ tape_id: source.finalize.tapeId, count: "2", credits: "12" }]);

    const hot = (
      await pool.query<{ messages: string }>(
        "SELECT messages FROM client_sessions WHERE id=$1 AND user_id=$2",
        [sessionId, userId],
      )
    ).rows[0]!;
    const anchors = JSON.parse(hot.messages) as MessageLike[];
    assert.equal(anchors.length, 1);
    assert.equal(anchors[0]?._turnTapeId, recovery.finalize.tapeId);
    const hydrated = await backend.getClientSession(sessionId, userId);
    const answer = (hydrated!.messages as MessageLike[]).find((message) => message.role === "assistant")!;
    assert.equal(answer.text, "the recovered complete answer");
    assert.deepEqual(answer.usage, {
      costCredits: "12",
      delegates: [{ agentId: "reviewer", costCredits: "3" }],
    });
    const storedRecovery = (
      await pool.query<{ usage: unknown; payload: Buffer }>(
        `SELECT t.usage,r.visible_payload AS payload
           FROM client_session_turn_tapes t
           JOIN client_session_turn_tape_records r
             ON r.session_id=t.session_id AND r.user_id=t.user_id AND r.tape_id=t.tape_id
            AND r.msg_id=t.billing_anchor_id
          WHERE t.session_id=$1 AND t.user_id=$2 AND t.tape_id=$3`,
        [sessionId, userId, recovery.finalize.tapeId],
      )
    ).rows[0]!;
    assert.deepEqual(storedRecovery.usage, {
      costCredits: "12",
      delegates: [{ agentId: "reviewer", costCredits: "3" }],
    });
    assert.deepEqual(JSON.parse(storedRecovery.payload.toString("utf8")).usage, storedRecovery.usage);

    assert.deepEqual(
      await backend.appendCostCredits(
        "recovery-late",
        userId,
        "5",
        "ccb-recovery-late",
        null,
        null,
        source.finalize.turnKey,
      ),
      { applied: "patched" },
    );
    const hydratedAfterLateCost = await backend.getClientSession(sessionId, userId);
    const answerAfterLateCost = (hydratedAfterLateCost!.messages as MessageLike[])
      .find((message) => message.role === "assistant")!;
    assert.deepEqual(answerAfterLateCost.usage, {
      costCredits: "17",
      delegates: [{ agentId: "reviewer", costCredits: "3" }],
    });
    assert.deepEqual(
      (await pool.query<{ tape_id: string; count: string; credits: string }>(
        `SELECT tape_id,COUNT(*)::text AS count,SUM(cost_credits)::text AS credits
           FROM turn_tape_cost_components WHERE session_id=$1 AND user_id=$2
          GROUP BY tape_id`,
        [sessionId, userId],
      )).rows,
      [{ tape_id: source.finalize.tapeId, count: "3", credits: "17" }],
    );

    await assert.rejects(
      pool.query(
        `DELETE FROM client_session_turn_tapes
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
        [sessionId, userId, source.finalize.tapeId],
      ),
      /turn_tape_recovery_links/,
    );
    assert.equal(await backend.deleteClientSession(sessionId, userId), true);
    assert.equal(
      (await pool.query("SELECT 1 FROM turn_tape_recovery_links WHERE session_id=$1", [sessionId])).rowCount,
      0,
    );
    assert.equal(
      (await pool.query("SELECT 1 FROM client_session_turn_tapes WHERE session_id=$1", [sessionId])).rowCount,
      0,
    );
  });

  maybe("recovery fails closed on pending cost and a changed source anchor", async () => {
    const sessionId = "s-tape-recovery-reject";
    const userId = "c:242";
    const createdAt = 1_784_394_447_613;
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const source = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 1,
      status: "crashed",
      turnKey: "3".repeat(64),
      text: "synthetic crash placeholder",
      createdAt,
    });
    const sourceDispatchId = randomUUID();
    await pool.query(
      `INSERT INTO turn_dispatches
         (dispatch_id,user_id,session_id,client_message_id,agent_id,model,request_hash,
          billing_request_id,status,owner_id,lease_until)
       VALUES ($1,242,$2,'recovery-reject-source-message','main','gpt-5.6-sol',$3,$4,
               'admitted','recovery-test',NOW() + INTERVAL '1 minute')`,
      [sourceDispatchId, sessionId, "b".repeat(64), `recovery-billing-${sourceDispatchId}`],
    );
    for (const part of source.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes, {
        dispatchId: sourceDispatchId,
        attemptNo: 1,
      });
    }
    const sourceFinalize = { ...source.finalize, dispatchId: sourceDispatchId, attemptNo: 1 };
    assert.equal((await backend.finalizeLosslessTurnTape(userId, sourceFinalize)).applied, "finalized");

    const recovery = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 1,
      status: "completed",
      turnKey: "4".repeat(64),
      text: "full held retry",
      usage: { costCredits: "0", delegates: [] },
      createdAt,
    });
    for (const part of recovery.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }
    const authorization = {
        sessionId,
        userId,
        sourceTapeId: source.finalize.tapeId,
        recoveryTapeId: recovery.finalize.tapeId,
        sourceTapeSha256: source.finalize.tapeSha256,
        recoveryTapeSha256: recovery.finalize.tapeSha256,
        reason: "held_retry_conflict" as const,
      };
    await pool.query(
      `UPDATE client_session_turn_tapes SET status='completed'
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
      [sessionId, userId, source.finalize.tapeId],
    );
    await assert.rejects(
      authorizeTurnTapeRecovery(authorization, { adminId: 1 }, pool),
      /requires a billed, dispatch-backed crashed source/,
    );
    await pool.query(
      `UPDATE client_session_turn_tapes SET status='crashed'
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
      [sessionId, userId, source.finalize.tapeId],
    );
    await pool.query(
      `UPDATE client_session_turn_tapes SET status='crashed'
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
      [sessionId, userId, recovery.finalize.tapeId],
    );
    await assert.rejects(
      authorizeTurnTapeRecovery(authorization, { adminId: 1 }, pool),
      /and a completed staged tape/,
    );
    await pool.query(
      `UPDATE client_session_turn_tapes SET status='completed'
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
      [sessionId, userId, recovery.finalize.tapeId],
    );
    await assert.rejects(
      authorizeTurnTapeRecovery(authorization, { adminId: 999 }, pool),
      (error: unknown) => (error as { code?: string }).code === "23503",
    );
    assert.equal(
      await authorizeTurnTapeRecovery(authorization, { adminId: 1 }, pool),
      "authorized",
    );
    assert.equal(
      await authorizeTurnTapeRecovery(authorization, { adminId: 1 }, pool),
      "idempotent",
    );
    assert.equal(
      (await pool.query(
        "SELECT 1 FROM admin_audit WHERE action='turn_tape.recover' AND target=$1",
        [`session:${sessionId}`],
      )).rowCount,
      1,
    );
    await pool.query(
      "UPDATE turn_dispatches SET outcome='completed' WHERE dispatch_id=$1",
      [sourceDispatchId],
    );
    await assert.rejects(
      backend.finalizeLosslessTurnTape(userId, recovery.finalize),
      /source dispatch is no longer an authoritative crash/,
    );
    await pool.query(
      "UPDATE turn_dispatches SET outcome='crashed' WHERE dispatch_id=$1",
      [sourceDispatchId],
    );
    await pool.query(
      `INSERT INTO pending_usage_patches
         (request_id,user_id,turn_key,cost_credits,created_at)
       VALUES ('recovery-pending',$1,$2,'1',1)`,
      [userId, recovery.finalize.turnKey],
    );
    await assert.rejects(
      backend.finalizeLosslessTurnTape(userId, recovery.finalize),
      /pending financial rows/,
    );
    await pool.query(
      "DELETE FROM pending_usage_patches WHERE request_id='recovery-pending' AND user_id=$1",
      [userId],
    );
    await pool.query(
      "UPDATE client_sessions SET messages='[]' WHERE id=$1 AND user_id=$2",
      [sessionId, userId],
    );
    await assert.rejects(
      backend.finalizeLosslessTurnTape(userId, recovery.finalize),
      /source no longer owns one complete hot anchor/,
    );
    const state = (
      await pool.query<{ finalized: boolean; costs: string }>(
        `SELECT t.finalized_at IS NOT NULL AS finalized,
                (SELECT COUNT(*)::text FROM turn_tape_cost_components c
                  WHERE c.session_id=t.session_id AND c.user_id=t.user_id AND c.tape_id=t.tape_id) AS costs
           FROM client_session_turn_tapes t
          WHERE t.session_id=$1 AND t.user_id=$2 AND t.tape_id=$3`,
        [sessionId, userId, recovery.finalize.tapeId],
      )
    ).rows[0]!;
    assert.deepEqual(state, { finalized: false, costs: "0" });
  });

  maybe("record staging commits complete 128-row batches and replays only the rolled-back batch", async () => {
    const sessionId = "s-record-stage-batches";
    const userId = "c:231";
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 1,
      status: "completed",
      turnKey: "9".repeat(64),
      text: "",
      createdAt: 1_783_944_500_000,
      runtimeEvents: Array.from({ length: 130 }, (_, index) => ({
        ordinal: index + 1,
        observedAt: 1_783_944_500_000 + index,
        source: "gateway",
        payload: { type: "batch-boundary", index },
      })),
    });
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }

    const previousBatching = process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING;
    process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING = "0";
    try {
      await pool.query(`
        CREATE OR REPLACE FUNCTION oc_test_fail_second_record_batch()
        RETURNS TRIGGER LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.tape_id='${tape.finalize.tapeId}' AND NEW.ordinal=129 THEN
            RAISE EXCEPTION 'fail second record batch';
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER trg_oc_test_fail_second_record_batch
        BEFORE INSERT ON client_session_turn_tape_records
        FOR EACH ROW EXECUTE FUNCTION oc_test_fail_second_record_batch();
      `);
      await assert.rejects(
        backend.finalizeLosslessTurnTape(userId, tape.finalize),
        /fail second record batch/,
      );
      assert.equal(
        (await pool.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count
             FROM client_session_turn_tape_records
            WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
          [sessionId, userId, tape.finalize.tapeId],
        )).rows[0]!.count,
        "128",
        "ordinal 128 must roll back with the failed second batch",
      );
      await pool.query(`
        DROP TRIGGER trg_oc_test_fail_second_record_batch
          ON client_session_turn_tape_records;
        DROP FUNCTION oc_test_fail_second_record_batch();
        CREATE TABLE oc_test_record_batch_replay (ordinal INTEGER NOT NULL);
        CREATE OR REPLACE FUNCTION oc_test_log_record_batch_replay()
        RETURNS TRIGGER LANGUAGE plpgsql AS $$
        BEGIN
          INSERT INTO oc_test_record_batch_replay(ordinal) VALUES (NEW.ordinal);
          RETURN NEW;
        END $$;
        CREATE TRIGGER trg_oc_test_log_record_batch_replay
        AFTER INSERT OR UPDATE ON client_session_turn_tape_records
        FOR EACH ROW EXECUTE FUNCTION oc_test_log_record_batch_replay();
      `);

      assert.equal(
        (await backend.finalizeLosslessTurnTape(userId, tape.finalize)).applied,
        "finalized",
      );
      assert.deepEqual(
        (await pool.query<{ ordinal: number }>(
          "SELECT DISTINCT ordinal FROM oc_test_record_batch_replay ORDER BY ordinal",
        )).rows.map((row) => row.ordinal),
        [128, 129],
        "the exact-summary replay must skip the committed first batch",
      );
      assert.deepEqual(
        (await pool.query<{ count: string; finalized: boolean }>(
          `SELECT COUNT(r.*)::text AS count,(t.finalized_at IS NOT NULL) AS finalized
             FROM client_session_turn_tapes t
             LEFT JOIN client_session_turn_tape_records r
               ON r.session_id=t.session_id AND r.user_id=t.user_id AND r.tape_id=t.tape_id
            WHERE t.session_id=$1 AND t.user_id=$2 AND t.tape_id=$3
            GROUP BY t.finalized_at`,
          [sessionId, userId, tape.finalize.tapeId],
        )).rows[0],
        { count: "130", finalized: true },
      );
    } finally {
      if (previousBatching === undefined) delete process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING;
      else process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING = previousBatching;
      await pool.query(`
        DROP TRIGGER IF EXISTS trg_oc_test_fail_second_record_batch
          ON client_session_turn_tape_records;
        DROP FUNCTION IF EXISTS oc_test_fail_second_record_batch();
        DROP TRIGGER IF EXISTS trg_oc_test_log_record_batch_replay
          ON client_session_turn_tape_records;
        DROP FUNCTION IF EXISTS oc_test_log_record_batch_replay();
        DROP TABLE IF EXISTS oc_test_record_batch_replay;
      `);
    }
  });

  maybe("repairs stale partial derived rows atomically under concurrent replay without double cost", async () => {
    const sessionId = "s-partial-derived-recovery";
    const userId = "c:227";
    const turnKey = "1".repeat(64);
    const requestId = "partial-derived-cost";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 1,
      status: "completed",
      turnKey,
      requestId,
      text: "the complete paid answer",
      tools: [{
        blockId: "partial-derived-tool",
        toolName: "Bash",
        inputJson: { command: "printf exact" },
        output: "exact tool output",
        completed: true,
      }],
      usage: { inputTokens: 11, outputTokens: 13 },
      createdAt: 1_783_944_000_000,
    });
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }
    await pool.query(
      `INSERT INTO pending_usage_patches
         (request_id,user_id,session_id,turn_key,cost_credits)
       VALUES ($1,$2,'ccb-partial-derived',$3,'207')`,
      [requestId, userId, turnKey],
    );

    // Force the terminal transaction to roll back after per-ordinal staging,
    // reproducing a process/release boundary with durable partial derived rows.
    await backend.finalizeLosslessTurnTape(userId, tape.finalize, { materialize: false });
    await pool.query(
      "UPDATE client_sessions SET messages='not-json' WHERE id=$1 AND user_id=$2",
      [sessionId, userId],
    );
    await assert.rejects(
      backend.finalizeLosslessTurnTape(userId, tape.finalize),
      /target session row malformed/,
    );
    await pool.query(
      "UPDATE client_sessions SET messages='[]' WHERE id=$1 AND user_id=$2",
      [sessionId, userId],
    );

    type RecordSnapshot = {
      msg_id: string;
      ordinal: number;
      role: string;
      ts: string;
      content_sha256: string;
      payload: Buffer;
      visible_payload: Buffer;
      visible_content_sha256: string;
      model_sidecar_complete: boolean;
    };
    type ModelSnapshot = {
      physical_ordinal: number;
      logical_ordinal: number;
      msg_id: string;
      role: string;
      semantic_text: string;
      token_estimate: number;
      ts: string | null;
      client_message_id: string | null;
    };
    const expectedRecords = (
      await pool.query<RecordSnapshot>(
        `SELECT msg_id,ordinal,role,ts::text,content_sha256,payload,visible_payload,
                visible_content_sha256,model_sidecar_complete
           FROM client_session_turn_tape_records
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3
          ORDER BY ordinal`,
        [sessionId, userId, tape.finalize.tapeId],
      )
    ).rows;
    const expectedModels = (
      await pool.query<ModelSnapshot>(
        `SELECT physical_ordinal,logical_ordinal,msg_id,role,semantic_text,
                token_estimate,ts::text,client_message_id
           FROM client_session_turn_tape_model_records
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3
          ORDER BY physical_ordinal,logical_ordinal`,
        [sessionId, userId, tape.finalize.tapeId],
      )
    ).rows;
    assert.ok(expectedRecords.length > 1);
    assert.ok(expectedModels.length > 0);
    const staleOrdinal = expectedModels[0]!.physical_ordinal;
    const stalePayload = Buffer.from('{"stale":true}', "utf8");
    await pool.query(
      `UPDATE client_session_turn_tape_records
          SET role='error',ts=ts+99,content_sha256=$4,payload=$5,
              visible_payload=$5,visible_content_sha256=$4,model_sidecar_complete=TRUE
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3 AND ordinal=$6`,
      [sessionId, userId, tape.finalize.tapeId, sha256(stalePayload), stalePayload, staleOrdinal],
    );
    await pool.query(
      `DELETE FROM client_session_turn_tape_model_records
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3 AND physical_ordinal=$4`,
      [sessionId, userId, tape.finalize.tapeId, staleOrdinal],
    );
    await pool.query(
      `INSERT INTO client_session_turn_tape_model_records
         (session_id,user_id,tape_id,physical_ordinal,logical_ordinal,msg_id,role,
          semantic_text,token_estimate,ts,client_message_id)
       VALUES ($1,$2,$3,$4,999,'stale-sidecar','error','stale semantic text',1,NULL,NULL)`,
      [sessionId, userId, tape.finalize.tapeId, staleOrdinal],
    );
    await pool.query(`
      CREATE TABLE oc_test_tape_record_updates (tape_id TEXT NOT NULL, ordinal INTEGER NOT NULL);
      CREATE OR REPLACE FUNCTION oc_test_log_tape_record_update()
      RETURNS TRIGGER LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO oc_test_tape_record_updates(tape_id,ordinal)
        VALUES (NEW.tape_id,NEW.ordinal);
        RETURN NEW;
      END $$;
      CREATE TRIGGER trg_oc_test_log_tape_record_update
      AFTER UPDATE ON client_session_turn_tape_records
      FOR EACH ROW EXECUTE FUNCTION oc_test_log_tape_record_update();
    `);

    try {
      const results = await Promise.all([
        backend.finalizeLosslessTurnTape(userId, tape.finalize),
        backend.finalizeLosslessTurnTape(userId, tape.finalize),
      ]);
      assert.deepEqual(
        results.map((result) => result.applied).sort(),
        ["finalized", "idempotent"],
      );
      const updatedOrdinals = (
        await pool.query<{ ordinal: number }>(
          `SELECT DISTINCT ordinal FROM oc_test_tape_record_updates
            WHERE tape_id=$1 ORDER BY ordinal`,
          [tape.finalize.tapeId],
        )
      ).rows.map((row) => row.ordinal);
      assert.deepEqual(
        updatedOrdinals,
        [staleOrdinal],
        "bulk exact summary must skip every already-correct ordinal",
      );
    } finally {
      await pool.query(`
        DROP TRIGGER IF EXISTS trg_oc_test_log_tape_record_update
          ON client_session_turn_tape_records;
        DROP FUNCTION IF EXISTS oc_test_log_tape_record_update();
        DROP TABLE IF EXISTS oc_test_tape_record_updates;
      `);
    }
    const repairedRecords = (
      await pool.query<RecordSnapshot>(
        `SELECT msg_id,ordinal,role,ts::text,content_sha256,payload,visible_payload,
                visible_content_sha256,model_sidecar_complete
           FROM client_session_turn_tape_records
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3
          ORDER BY ordinal`,
        [sessionId, userId, tape.finalize.tapeId],
      )
    ).rows;
    const repairedModels = (
      await pool.query<ModelSnapshot>(
        `SELECT physical_ordinal,logical_ordinal,msg_id,role,semantic_text,
                token_estimate,ts::text,client_message_id
           FROM client_session_turn_tape_model_records
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3
          ORDER BY physical_ordinal,logical_ordinal`,
        [sessionId, userId, tape.finalize.tapeId],
      )
    ).rows;
    assert.deepEqual(repairedRecords, expectedRecords);
    assert.deepEqual(repairedModels, expectedModels);
    assert.equal(
      (await backend.finalizeLosslessTurnTape(userId, tape.finalize)).applied,
      "idempotent",
    );
    const billing = (
      await pool.query<{ count: string; credits: string }>(
        `SELECT COUNT(*)::text AS count,COALESCE(SUM(cost_credits),0)::text AS credits
           FROM turn_tape_cost_components
          WHERE request_id=$1 AND user_id=$2`,
        [requestId, userId],
      )
    ).rows[0]!;
    assert.deepEqual(billing, { count: "1", credits: "207" });
    assert.equal(
      (await pool.query(
        "SELECT 1 FROM pending_usage_patches WHERE request_id=$1 AND user_id=$2",
        [requestId, userId],
      )).rowCount,
      0,
      "the pending paid component is folded exactly once",
    );
  });

  maybe("exact summary repairs every mutable record and model field it verifies", async () => {
    const cases: Array<{
      name: string;
      mutate: (args: {
        sessionId: string;
        userId: string;
        tapeId: string;
        ordinal: number;
      }) => Promise<void>;
    }> = [
      {
        name: "declared raw hash",
        mutate: async ({ sessionId, userId, tapeId, ordinal }) => {
          await pool.query(
            `UPDATE client_session_turn_tape_records SET content_sha256=$5
              WHERE session_id=$1 AND user_id=$2 AND tape_id=$3 AND ordinal=$4`,
            [sessionId, userId, tapeId, ordinal, "f".repeat(64)],
          );
        },
      },
      {
        name: "raw payload bytes",
        mutate: async ({ sessionId, userId, tapeId, ordinal }) => {
          await pool.query(
            `UPDATE client_session_turn_tape_records SET payload=convert_to('{"corrupt":true}','UTF8')
              WHERE session_id=$1 AND user_id=$2 AND tape_id=$3 AND ordinal=$4`,
            [sessionId, userId, tapeId, ordinal],
          );
        },
      },
      {
        name: "declared visible hash",
        mutate: async ({ sessionId, userId, tapeId, ordinal }) => {
          await pool.query(
            `UPDATE client_session_turn_tape_records SET visible_content_sha256=$5
              WHERE session_id=$1 AND user_id=$2 AND tape_id=$3 AND ordinal=$4`,
            [sessionId, userId, tapeId, ordinal, "e".repeat(64)],
          );
        },
      },
      {
        name: "visible payload bytes",
        mutate: async ({ sessionId, userId, tapeId, ordinal }) => {
          await pool.query(
            `UPDATE client_session_turn_tape_records
                SET visible_payload=convert_to('{"visible":"corrupt"}','UTF8')
              WHERE session_id=$1 AND user_id=$2 AND tape_id=$3 AND ordinal=$4`,
            [sessionId, userId, tapeId, ordinal],
          );
        },
      },
      {
        name: "sidecar marker",
        mutate: async ({ sessionId, userId, tapeId, ordinal }) => {
          await pool.query(
            `UPDATE client_session_turn_tape_records SET model_sidecar_complete=FALSE
              WHERE session_id=$1 AND user_id=$2 AND tape_id=$3 AND ordinal=$4`,
            [sessionId, userId, tapeId, ordinal],
          );
        },
      },
      ...([
        ["model logical identity", "logical_ordinal=logical_ordinal+1000"],
        ["model msg id", "msg_id=msg_id||'-corrupt'"],
        ["model role", "role='error'"],
        ["model semantic text", "semantic_text=semantic_text||'-corrupt'"],
        ["model token estimate", "token_estimate=token_estimate+1"],
        ["model timestamp", "ts=COALESCE(ts,0)+1"],
        ["model client message id", "client_message_id='corrupt-client-message'"],
      ] as const).map(([name, assignment]) => ({
        name,
        mutate: async ({ sessionId, userId, tapeId, ordinal }: {
          sessionId: string;
          userId: string;
          tapeId: string;
          ordinal: number;
        }) => {
          await pool.query(
            `UPDATE client_session_turn_tape_model_records SET ${assignment}
              WHERE session_id=$1 AND user_id=$2 AND tape_id=$3 AND physical_ordinal=$4`,
            [sessionId, userId, tapeId, ordinal],
          );
        },
      })),
      {
        name: "missing model row",
        mutate: async ({ sessionId, userId, tapeId, ordinal }) => {
          await pool.query(
            `DELETE FROM client_session_turn_tape_model_records
              WHERE session_id=$1 AND user_id=$2 AND tape_id=$3 AND physical_ordinal=$4`,
            [sessionId, userId, tapeId, ordinal],
          );
        },
      },
      {
        name: "extra model row",
        mutate: async ({ sessionId, userId, tapeId, ordinal }) => {
          await pool.query(
            `INSERT INTO client_session_turn_tape_model_records
               (session_id,user_id,tape_id,physical_ordinal,logical_ordinal,msg_id,role,
                semantic_text,token_estimate,ts,client_message_id)
             VALUES ($1,$2,$3,$4,999999,'extra-model','error','extra',1,NULL,NULL)`,
            [sessionId, userId, tapeId, ordinal],
          );
        },
      },
    ];

    for (const [index, entry] of cases.entries()) {
      const sessionId = `s-summary-field-${index}`;
      const userId = `u-summary-field-${index}`;
      const tape = buildTape({
        sessionId,
        agentId: "main",
        turnIndex: 1,
        status: "completed",
        turnKey: sha256(`summary-field-${index}`),
        text: `summary field ${entry.name}`,
        createdAt: 1_783_944_100_000 + index,
      });
      await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
      for (const part of tape.parts) {
        await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
      }
      await backend.finalizeLosslessTurnTape(userId, tape.finalize, { materialize: false });
      await pool.query(
        "UPDATE client_sessions SET messages='not-json' WHERE id=$1 AND user_id=$2",
        [sessionId, userId],
      );
      await assert.rejects(
        backend.finalizeLosslessTurnTape(userId, tape.finalize),
        /target session row malformed/,
      );
      await pool.query(
        "UPDATE client_sessions SET messages='[]' WHERE id=$1 AND user_id=$2",
        [sessionId, userId],
      );

      const expectedRecord = (
        await pool.query<{
          msg_id: string;
          role: string;
          ts: string;
          content_sha256: string;
          payload: Buffer;
          visible_payload: Buffer;
          visible_content_sha256: string;
          model_sidecar_complete: boolean;
        }>(
          `SELECT msg_id,role,ts::text,content_sha256,payload,visible_payload,
                  visible_content_sha256,model_sidecar_complete
             FROM client_session_turn_tape_records
            WHERE session_id=$1 AND user_id=$2 AND tape_id=$3
            ORDER BY ordinal LIMIT 1`,
          [sessionId, userId, tape.finalize.tapeId],
        )
      ).rows[0]!;
      const ordinal = (
        await pool.query<{ ordinal: number }>(
          `SELECT physical_ordinal AS ordinal
             FROM client_session_turn_tape_model_records
            WHERE session_id=$1 AND user_id=$2 AND tape_id=$3
            ORDER BY physical_ordinal,logical_ordinal LIMIT 1`,
          [sessionId, userId, tape.finalize.tapeId],
        )
      ).rows[0]!.ordinal;
      const expectedModels = (
        await pool.query(
          `SELECT physical_ordinal,logical_ordinal,msg_id,role,semantic_text,
                  token_estimate,ts::text,client_message_id
             FROM client_session_turn_tape_model_records
            WHERE session_id=$1 AND user_id=$2 AND tape_id=$3 AND physical_ordinal=$4
            ORDER BY logical_ordinal`,
          [sessionId, userId, tape.finalize.tapeId, ordinal],
        )
      ).rows;

      await entry.mutate({ sessionId, userId, tapeId: tape.finalize.tapeId, ordinal });
      assert.equal(
        (await backend.finalizeLosslessTurnTape(userId, tape.finalize)).applied,
        "finalized",
        entry.name,
      );
      const repairedRecord = (
        await pool.query(
          `SELECT msg_id,role,ts::text,content_sha256,payload,visible_payload,
                  visible_content_sha256,model_sidecar_complete
             FROM client_session_turn_tape_records
            WHERE session_id=$1 AND user_id=$2 AND tape_id=$3
            ORDER BY ordinal LIMIT 1`,
          [sessionId, userId, tape.finalize.tapeId],
        )
      ).rows[0]!;
      const repairedModels = (
        await pool.query(
          `SELECT physical_ordinal,logical_ordinal,msg_id,role,semantic_text,
                  token_estimate,ts::text,client_message_id
             FROM client_session_turn_tape_model_records
            WHERE session_id=$1 AND user_id=$2 AND tape_id=$3 AND physical_ordinal=$4
            ORDER BY logical_ordinal`,
          [sessionId, userId, tape.finalize.tapeId, ordinal],
        )
      ).rows;
      assert.deepEqual(repairedRecord, expectedRecord, entry.name);
      assert.deepEqual(repairedModels, expectedModels, entry.name);
    }
  });

  maybe("exact summary stays two bulk queries instead of one query per physical record", async () => {
    const sessionId = "s-summary-query-count";
    const userId = "u-summary-query-count";
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 1,
      status: "completed",
      turnKey: "3".repeat(64),
      text: "bulk summary complete",
      tools: Array.from({ length: 120 }, (_, index) => ({
        blockId: `summary-tool-${index}`,
        toolName: "Bash",
        inputJson: { command: `printf ${index}` },
        output: `summary-output-${index}`,
        completed: true,
        arrivedAt: 1_783_944_200_000 + index,
      })),
      createdAt: 1_783_944_200_500,
    });
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }
    await backend.finalizeLosslessTurnTape(userId, tape.finalize, { materialize: false });
    await pool.query(
      "UPDATE client_sessions SET messages='not-json' WHERE id=$1 AND user_id=$2",
      [sessionId, userId],
    );
    await assert.rejects(
      backend.finalizeLosslessTurnTape(userId, tape.finalize),
      /target session row malformed/,
    );
    await pool.query(
      "UPDATE client_sessions SET messages='[]' WHERE id=$1 AND user_id=$2",
      [sessionId, userId],
    );

    let recordSummaries = 0;
    let modelSummaries = 0;
    const proxyPool = {
      query: async (...args: unknown[]) => {
        const first = args[0] as string | { text?: string } | undefined;
        const sql = typeof first === "string" ? first : first?.text ?? "";
        if (/AS payload_sha256/i.test(sql)) recordSummaries += 1;
        if (/AS semantic_text_sha256/i.test(sql)) modelSummaries += 1;
        return (pool.query as (...queryArgs: unknown[]) => Promise<unknown>)(...args);
      },
      connect: () => pool.connect(),
    };
    const observedBackend = createPgSessionsBackend(proxyPool as unknown as Pool, {
      expectedGeneration: GENERATION,
    });
    assert.equal(
      (await observedBackend.finalizeLosslessTurnTape(userId, tape.finalize)).applied,
      "finalized",
    );
    assert.deepEqual(
      { recordSummaries, modelSummaries },
      { recordSummaries: 1, modelSummaries: 1 },
    );
    assert.equal(
      (await pool.query(
        `SELECT COUNT(*)::int AS count FROM client_session_turn_tape_records
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
        [sessionId, userId, tape.finalize.tapeId],
      )).rows[0]!.count,
      121,
    );
  });

  maybe("final header-lock verification rehashes bytes changed after the exact summary", async () => {
    for (const field of ["payload", "visible_payload"] as const) {
      const sessionId = `s-summary-toctou-${field}`;
      const userId = `u-summary-toctou-${field}`;
      const tape = buildTape({
        sessionId,
        agentId: "main",
        turnIndex: 1,
        status: "completed",
        turnKey: sha256(`summary-toctou-${field}`),
        text: `summary TOCTOU ${field}`,
        createdAt: 1_783_944_250_000,
      });
      await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
      for (const part of tape.parts) {
        await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
      }
      await backend.finalizeLosslessTurnTape(userId, tape.finalize, { materialize: false });
      await pool.query(
        "UPDATE client_sessions SET messages='not-json' WHERE id=$1 AND user_id=$2",
        [sessionId, userId],
      );
      await assert.rejects(
        backend.finalizeLosslessTurnTape(userId, tape.finalize),
        /target session row malformed/,
      );
      await pool.query(
        "UPDATE client_sessions SET messages='[]' WHERE id=$1 AND user_id=$2",
        [sessionId, userId],
      );

      let corruptedAfterSummary = false;
      const proxyPool = {
        query: async (...args: unknown[]) => {
          const result = await (pool.query as (...queryArgs: unknown[]) => Promise<unknown>)(...args);
          const first = args[0] as string | { text?: string } | undefined;
          const sql = typeof first === "string" ? first : first?.text ?? "";
          if (!corruptedAfterSummary && /AS semantic_text_sha256/i.test(sql)) {
            corruptedAfterSummary = true;
            await pool.query(
              `UPDATE client_session_turn_tape_records
                  SET ${field}=convert_to('{"postSummary":"corrupt"}','UTF8')
                WHERE session_id=$1 AND user_id=$2 AND tape_id=$3 AND ordinal=0`,
              [sessionId, userId, tape.finalize.tapeId],
            );
          }
          return result;
        },
        connect: () => pool.connect(),
      };
      const observedBackend = createPgSessionsBackend(proxyPool as unknown as Pool, {
        expectedGeneration: GENERATION,
      });
      await assert.rejects(
        observedBackend.finalizeLosslessTurnTape(userId, tape.finalize),
        /staged record manifest conflict/,
      );
      assert.equal(corruptedAfterSummary, true);
      assert.equal(
        (await pool.query<{ finalized_at: string | null }>(
          `SELECT finalized_at::text FROM client_session_turn_tapes
            WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
          [sessionId, userId, tape.finalize.tapeId],
        )).rows[0]!.finalized_at,
        null,
        `${field} corruption must not be finalized`,
      );
      assert.equal(
        (await backend.finalizeLosslessTurnTape(userId, tape.finalize)).applied,
        "finalized",
      );
      const repaired = (
        await pool.query<{
          content_sha256: string;
          payload_sha256: string;
          visible_content_sha256: string;
          visible_payload_sha256: string;
        }>(
          `SELECT content_sha256,
                  encode(public.digest(payload,'sha256'),'hex') AS payload_sha256,
                  visible_content_sha256,
                  encode(public.digest(visible_payload,'sha256'),'hex') AS visible_payload_sha256
             FROM client_session_turn_tape_records
            WHERE session_id=$1 AND user_id=$2 AND tape_id=$3 AND ordinal=0`,
          [sessionId, userId, tape.finalize.tapeId],
        )
      ).rows[0]!;
      assert.equal(repaired.payload_sha256, repaired.content_sha256);
      assert.equal(repaired.visible_payload_sha256, repaired.visible_content_sha256);
    }
  });

  maybe("billing work rolls back if the terminal tape update fails, then concurrent replay charges once", async () => {
    const sessionId = "s-finalize-billing-boundary";
    const userId = "c:228";
    const turnKey = "4".repeat(64);
    const requestId = "finalize-billing-boundary";
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 1,
      status: "completed",
      turnKey,
      requestId,
      text: "atomic billing boundary answer",
      createdAt: 1_783_944_300_000,
    });
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }
    await pool.query(
      `INSERT INTO pending_usage_patches
         (request_id,user_id,session_id,turn_key,cost_credits)
       VALUES ($1,$2,'ccb-billing-boundary',$3,'344')`,
      [requestId, userId, turnKey],
    );
    await pool.query(`
      CREATE OR REPLACE FUNCTION oc_test_fail_terminal_tape_update()
      RETURNS TRIGGER LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.tape_id='${tape.finalize.tapeId}' AND NEW.finalized_at IS NOT NULL THEN
          RAISE EXCEPTION 'test terminal tape update failure';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER trg_oc_test_fail_terminal_tape_update
      BEFORE UPDATE ON client_session_turn_tapes
      FOR EACH ROW EXECUTE FUNCTION oc_test_fail_terminal_tape_update();
    `);
    try {
      await assert.rejects(
        backend.finalizeLosslessTurnTape(userId, tape.finalize),
        /test terminal tape update failure/,
      );
      assert.equal(
        (await pool.query(
          `SELECT 1 FROM turn_tape_cost_components
            WHERE request_id=$1 AND user_id=$2`,
          [requestId, userId],
        )).rowCount,
        0,
        "cost component must roll back with the terminal header",
      );
      assert.equal(
        (await pool.query(
          `SELECT 1 FROM pending_usage_patches
            WHERE request_id=$1 AND user_id=$2`,
          [requestId, userId],
        )).rowCount,
        1,
        "pending cost must remain recoverable",
      );
      assert.equal(
        (await pool.query<{ finalized_at: string | null }>(
          `SELECT finalized_at::text FROM client_session_turn_tapes
            WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
          [sessionId, userId, tape.finalize.tapeId],
        )).rows[0]!.finalized_at,
        null,
      );
    } finally {
      await pool.query(`
        DROP TRIGGER IF EXISTS trg_oc_test_fail_terminal_tape_update
          ON client_session_turn_tapes;
        DROP FUNCTION IF EXISTS oc_test_fail_terminal_tape_update();
      `);
    }

    const results = await Promise.all([
      backend.finalizeLosslessTurnTape(userId, tape.finalize),
      backend.finalizeLosslessTurnTape(userId, tape.finalize),
    ]);
    assert.deepEqual(
      results.map((result) => result.applied).sort(),
      ["finalized", "idempotent"],
    );
    assert.deepEqual(
      (await pool.query<{ count: string; credits: string }>(
        `SELECT COUNT(*)::text AS count,COALESCE(SUM(cost_credits),0)::text AS credits
           FROM turn_tape_cost_components
          WHERE request_id=$1 AND user_id=$2`,
        [requestId, userId],
      )).rows[0],
      { count: "1", credits: "344" },
    );
    assert.equal(
      (await pool.query(
        `SELECT 1 FROM pending_usage_patches
          WHERE request_id=$1 AND user_id=$2`,
        [requestId, userId],
      )).rowCount,
      0,
    );
  });

  maybe("a real HTTP client abort does not cancel finalize and the concurrent replay is idempotent", async () => {
    const sessionId = "s-http-abort-finalize";
    const numericUserId = 229;
    const userId = `c:${numericUserId}`;
    const turnKey = "5".repeat(64);
    const requestId = "http-abort-finalize";
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 1,
      status: "completed",
      turnKey,
      requestId,
      text: "commit after the HTTP client disconnects",
      createdAt: 1_783_944_400_000,
    });
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }
    await pool.query(
      `INSERT INTO pending_usage_patches
         (request_id,user_id,session_id,turn_key,cost_credits)
       VALUES ($1,$2,'ccb-http-abort',$3,'502')`,
      [requestId, userId, turnKey],
    );

    const barrierKey = 1_780_178;
    const locker = await pool.connect();
    await locker.query("SELECT pg_advisory_lock($1)", [barrierKey]);
    await pool.query(`
      CREATE OR REPLACE FUNCTION oc_test_wait_before_terminal_tape_update()
      RETURNS TRIGGER LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.tape_id='${tape.finalize.tapeId}' AND OLD.visible_at IS NULL AND NEW.visible_at IS NOT NULL THEN
          PERFORM pg_advisory_xact_lock(${barrierKey});
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER trg_oc_test_wait_before_terminal_tape_update
      BEFORE UPDATE ON client_session_turn_tapes
      FOR EACH ROW EXECUTE FUNCTION oc_test_wait_before_terminal_tape_update();
    `);

    const secret = "a".repeat(64);
    const token = `oc-v3.7.${secret}`;
    const hostUuid = "http-abort-host";
    const boundIp = "172.30.0.229";
    const identityRepo = {
      async findActiveByHostAndBoundIp(host: string, ip: string) {
        if (host !== hostUuid || ip !== boundIp) return null;
        return {
          id: 7,
          user_id: numericUserId,
          host_uuid: hostUuid,
          bound_ip: boundIp,
          secret_hash: createHash("sha256").update(Buffer.from(secret, "hex")).digest(),
        };
      },
    } as ContainerIdentityRepo;
    const handler = makeServerAuthoredHandler({
      identityRepo,
      storage: {} as ServerAuthoredStorage,
      losslessTurnTapeStorage: backend,
      metric: () => undefined,
    });
    let handlerError: unknown;
    const server = createServer((req, res) => {
      void handler(req, res, { hostUuid, boundIp }).catch((err) => {
        handlerError = err;
        res.destroy(err as Error);
      });
    });
    let lockerHeld = true;
    let serverListening = false;
    try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    serverListening = true;
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const url = `http://127.0.0.1:${address.port}${SERVER_AUTHORED_PATH}`;
    const headers = {
      "content-type": "application/json; charset=utf-8",
      authorization: `Bearer ${token}`,
    };
    const body = JSON.stringify(tape.finalize);
    const controller = new AbortController();
    const first = undiciRequest(url, {
      method: "POST",
      headers,
      body,
      signal: controller.signal,
    });

    const waitDeadline = Date.now() + 5_000;
    let barrierObserved = false;
    while (Date.now() < waitDeadline) {
      barrierObserved = Boolean((
        await pool.query<{ waiting: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM pg_locks
              WHERE locktype='advisory' AND classid=0 AND objid=$1 AND NOT granted
           ) AS waiting`,
          [barrierKey],
        )
      ).rows[0]?.waiting);
      if (barrierObserved) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(barrierObserved, true, "first finalize must reach the Phase A visibility barrier");

    const replay = undiciRequest(url, { method: "POST", headers, body });
    controller.abort();
    await assert.rejects(first, /abort/i);
    await locker.query("SELECT pg_advisory_unlock($1)", [barrierKey]);
    locker.release();
    lockerHeld = false;

    const replayResponse = await replay;
    const replayBody = JSON.parse(await replayResponse.body.text()) as {
      ok: boolean;
      idempotent?: boolean;
    };
    assert.equal(replayResponse.statusCode, 200);
    assert.equal(replayBody.ok, true);
    assert.equal(replayBody.idempotent, true);
    assert.equal(handlerError, undefined);
    assert.deepEqual(
      (await pool.query<{ finalized: boolean; parts: string }>(
        `SELECT finalized_at IS NOT NULL AS finalized,
                (SELECT COUNT(*)::text FROM client_session_turn_tape_parts p
                  WHERE p.session_id=t.session_id AND p.user_id=t.user_id AND p.tape_id=t.tape_id) AS parts
           FROM client_session_turn_tapes t
          WHERE t.session_id=$1 AND t.user_id=$2 AND t.tape_id=$3`,
        [sessionId, userId, tape.finalize.tapeId],
      )).rows[0],
      { finalized: false, parts: String(tape.parts.length) },
    );
    assert.equal(
      (await backend.finalizeLosslessTurnTape(userId, tape.finalize)).applied,
      "finalized",
      "the asynchronous Phase B worker can finish after the HTTP request is gone",
    );
    assert.deepEqual(
      (await pool.query<{ finalized: boolean; parts: string }>(
        `SELECT finalized_at IS NOT NULL AS finalized,
                (SELECT COUNT(*)::text FROM client_session_turn_tape_parts p
                  WHERE p.session_id=t.session_id AND p.user_id=t.user_id AND p.tape_id=t.tape_id) AS parts
           FROM client_session_turn_tapes t
          WHERE t.session_id=$1 AND t.user_id=$2 AND t.tape_id=$3`,
        [sessionId, userId, tape.finalize.tapeId],
      )).rows[0],
      { finalized: true, parts: "0" },
    );
    assert.deepEqual(
      (await pool.query<{ count: string; credits: string }>(
        `SELECT COUNT(*)::text AS count,COALESCE(SUM(cost_credits),0)::text AS credits
           FROM turn_tape_cost_components
          WHERE request_id=$1 AND user_id=$2`,
        [requestId, userId],
      )).rows[0],
      { count: "1", credits: "502" },
    );
    assert.equal(
      (await pool.query(
        "SELECT 1 FROM pending_usage_patches WHERE request_id=$1 AND user_id=$2",
        [requestId, userId],
      )).rowCount,
      0,
    );
    } finally {
      if (lockerHeld) {
        await locker.query("SELECT pg_advisory_unlock($1)", [barrierKey]);
        locker.release();
      }
      await pool.query(`
        DROP TRIGGER IF EXISTS trg_oc_test_wait_before_terminal_tape_update
          ON client_session_turn_tapes;
        DROP FUNCTION IF EXISTS oc_test_wait_before_terminal_tape_update();
      `);
      if (serverListening) {
        await new Promise<void>((resolve, reject) => {
          server.close((err) => err ? reject(err) : resolve());
          server.closeAllConnections();
        });
      }
    }
  });

  maybe("an agent-group compatibility trigger cannot delete source parts outside its ordinal rollback", async () => {
    const sessionId = "s-agent-group-trigger-rollback";
    const userId = "u-agent-group-trigger-rollback";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 1,
      status: "completed",
      turnKey: "2".repeat(64),
      text: "answer after delegated work",
      agentGroups: [{
        runId: "trigger-rollback-agent-group",
        agentId: "reviewer",
        goal: "review exact output",
        status: "ok",
        resultSummary: "exact delegated result",
        completedAt: 1_783_944_000_010,
      }],
      createdAt: 1_783_944_000_000,
    });
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }
    await pool.query(`
      CREATE OR REPLACE FUNCTION oc_test_delete_parts_on_agent_group()
      RETURNS TRIGGER LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.role='agent-group' THEN
          DELETE FROM client_session_turn_tape_parts
           WHERE session_id=NEW.session_id AND user_id=NEW.user_id AND tape_id=NEW.tape_id;
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER trg_oc_test_delete_parts_on_agent_group
      BEFORE INSERT OR UPDATE OF payload,role ON client_session_turn_tape_records
      FOR EACH ROW EXECUTE FUNCTION oc_test_delete_parts_on_agent_group();
    `);
    try {
      await assert.rejects(
        backend.finalizeLosslessTurnTape(userId, tape.finalize),
        /source parts changed during record staging/,
      );
      const state = (
        await pool.query<{ finalized_at: string | null; parts: string; groups: string }>(
          `SELECT t.finalized_at::text,
                  (SELECT COUNT(*)::text FROM client_session_turn_tape_parts p
                    WHERE p.session_id=t.session_id AND p.user_id=t.user_id AND p.tape_id=t.tape_id) AS parts,
                  (SELECT COUNT(*)::text FROM client_session_turn_tape_records r
                    WHERE r.session_id=t.session_id AND r.user_id=t.user_id AND r.tape_id=t.tape_id
                      AND r.role='agent-group') AS groups
             FROM client_session_turn_tapes t
            WHERE t.session_id=$1 AND t.user_id=$2 AND t.tape_id=$3`,
          [sessionId, userId, tape.finalize.tapeId],
        )
      ).rows[0]!;
      assert.equal(state.finalized_at, null);
      assert.equal(Number(state.parts), tape.parts.length, "trigger DELETE rolled back with the record");
      assert.equal(state.groups, "0", "the trigger-mutated agent-group row also rolled back");
    } finally {
      await pool.query(`
        DROP TRIGGER IF EXISTS trg_oc_test_delete_parts_on_agent_group
          ON client_session_turn_tape_records;
        DROP FUNCTION IF EXISTS oc_test_delete_parts_on_agent_group();
      `);
    }
    assert.equal((await backend.finalizeLosslessTurnTape(userId, tape.finalize)).applied, "finalized");
  });

  maybe("an incomplete physically impossible declaration cannot head-of-line block a complete tape", async () => {
    const incompleteSessionId = "s-incomplete-huge-tape";
    const completeSessionId = "s-complete-after-incomplete";
    const incompleteUserId = "u-incomplete-huge-tape";
    const completeUserId = "u-complete-after-incomplete";
    await backend.upsertClientSession(mkSession({ id: incompleteSessionId, userId: incompleteUserId }));
    await backend.upsertClientSession(mkSession({ id: completeSessionId, userId: completeUserId }));

    // This declaration is intentionally much larger than a normal Node heap,
    // but only its first valid fixed-size part exists. The former admission
    // path waited on totalBytes before noticing the missing parts and poisoned
    // the process-global FIFO forever.
    const incompleteTotalBytes = 16 * 1024 * 1024 * 1024;
    const incompletePartCount = Math.ceil(incompleteTotalBytes / LOSSLESS_TURN_TAPE_PART_BYTES);
    const firstPart = Buffer.alloc(LOSSLESS_TURN_TAPE_PART_BYTES, 0x7b);
    const incompleteBase = {
      protocolVersion: LOSSLESS_TURN_TAPE_VERSION,
      sessionId: incompleteSessionId,
      agentId: "main",
      turnIndex: 1,
      status: "completed" as const,
      turnKey: "d".repeat(64),
      tapeId: "e".repeat(64),
      tapeSha256: "f".repeat(64),
      totalBytes: incompleteTotalBytes,
      partCount: incompletePartCount,
      createdAt: 1_783_944_000_000,
    };
    await backend.stageLosslessTurnTapePart(incompleteUserId, {
      ...incompleteBase,
      action: "part",
      partIndex: 0,
      partSha256: sha256(firstPart),
      data: firstPart.toString("base64"),
    }, firstPart);

    const complete = buildTape({
      sessionId: completeSessionId,
      agentId: "main",
      turnIndex: 1,
      status: "completed",
      turnKey: "c".repeat(64),
      text: "normal exact answer",
      createdAt: 1_783_944_000_001,
    });
    for (const part of complete.parts) {
      await backend.stageLosslessTurnTapePart(completeUserId, part.request, part.bytes);
    }

    const incompleteFinalize = backend.finalizeLosslessTurnTape(incompleteUserId, {
      ...incompleteBase,
      action: "finalize",
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    const completeFinalize = backend.finalizeLosslessTurnTape(completeUserId, complete.finalize);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const [incompleteResult, completeResult] = await Promise.race([
      Promise.all([incompleteFinalize, completeFinalize]),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error("incomplete tape blocked the following complete finalize")),
          2_000,
        );
      }),
    ]).finally(() => {
      if (timeout) clearTimeout(timeout);
    });
    assert.deepEqual(incompleteResult, { applied: "incomplete" });
    assert.deepEqual(completeResult, {
      applied: "finalized",
      recordCount: 1,
      engineBillings: [],
    });
  });

  maybe("stages later immutable parts while a concurrent writer holds the hot session row", async () => {
    const sessionId = "s-tape-stage-no-hot-row-lock";
    const userId = "u-tape-stage-no-hot-row-lock";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 1,
      status: "completed",
      turnKey: "7".repeat(64),
      text: "large exact answer".repeat(80_000),
      createdAt: 1_783_944_000_000,
    });
    assert.ok(tape.parts.length > 1);
    await backend.stageLosslessTurnTapePart(userId, tape.parts[0]!.request, tape.parts[0]!.bytes);

    const locker = await pool.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM client_sessions WHERE id=$1 FOR UPDATE", [sessionId]);
      const staged = backend.stageLosslessTurnTapePart(
        userId,
        tape.parts[1]!.request,
        tape.parts[1]!.bytes,
      );
      const result = await Promise.race([
        staged,
        new Promise<never>((_, reject) => setTimeout(
          () => reject(new Error("part staging waited on the unrelated hot session row")),
          1_000,
        )),
      ]);
      assert.deepEqual(result, { applied: "stored" });
    } finally {
      await locker.query("ROLLBACK");
      locker.release();
    }
  });

  maybe("waived terminal tape commits one immutable pending billing fence", async () => {
    const sessionId = "s-waived-terminal";
    const userId = "c:7";
    const turnKey = "8".repeat(64);
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 1,
      status: "crashed",
      waiveReason: "platform_authority_expired",
      turnKey,
      text: "",
      errorCode: "MODEL_AUTHORITY_EXPIRED",
      errorDetail: "safe platform message",
      createdAt: 1_783_944_000_000,
    });
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }
    assert.deepEqual(await backend.finalizeLosslessTurnTape(userId, tape.finalize), {
      applied: "finalized",
      recordCount: 1,
      engineBillings: [],
      settlementHandoff: true,
    });
    assert.deepEqual(await backend.finalizeLosslessTurnTape(userId, tape.finalize), {
      applied: "idempotent",
      recordCount: 1,
      engineBillings: [],
      settlementHandoff: true,
    });
    const rows = await pool.query<{
      waive_reason: string;
      reason: string;
      status: string;
    }>(
      `SELECT t.waive_reason,w.reason,w.status
         FROM client_session_turn_tapes t
         JOIN turn_waivers w ON w.user_id=7 AND w.turn_key=t.turn_key
        WHERE t.session_id=$1 AND t.user_id=$2`,
      [sessionId, userId],
    );
    assert.deepEqual(rows.rows, [{
      waive_reason: "platform_authority_expired",
      reason: "platform_authority_expired",
      status: "pending",
    }]);

    for (const view of [undefined, { view: "timeline" as const }]) {
      const hydrated = await backend.getClientSession(sessionId, userId, view);
      const messages = hydrated?.messages as MessageLike[] | undefined;
      const assistant = messages?.find((message) => message.role === "assistant");
      assert.equal(
        assistant?._turnKey,
        turnKey,
        "billing anchor must retain its exact logical turn for live waiver projection",
      );
      assert.equal(
        (assistant?.usage as { waived?: boolean } | undefined)?.waived,
        undefined,
        "a pending decision must not claim that refund and receipt already completed",
      );
    }

    await pool.query(
      `UPDATE turn_waivers
          SET status='applied', applied_at=NOW(), inbox_message_id=901
        WHERE user_id=7 AND turn_key=$1`,
      [turnKey],
    );
    for (const view of [undefined, { view: "timeline" as const }]) {
      const hydrated = await backend.getClientSession(sessionId, userId, view);
      const assistant = (hydrated?.messages as MessageLike[] | undefined)
        ?.find((message) => message.role === "assistant");
      assert.equal(
        (assistant?.usage as { waived?: boolean } | undefined)?.waived,
        true,
        "an applied waiver with receipt must survive refresh and cross-device hydration",
      );
    }

    await assert.rejects(
      backend.finalizeLosslessTurnTape(userId, {
        ...tape.finalize,
        waiveReason: "idle_timeout",
      }),
      /finalize header conflict/,
    );
  });

  maybe("publishes goal usage only after finalize and late-cost commits", async () => {
    const sessionId = "s-goal-live-usage";
    const userId = "c:42";
    const goalId = "11111111-1111-4111-8111-111111111111";
    const turnKey = "9".repeat(64);
    const observations: Array<{ revision: string; tapeFinalized: boolean; components: number }> = [];
    const observedBackend = createPgSessionsBackend(pool, {
      expectedGeneration: GENERATION,
      onGoalUsageChanged: async (changedUserId, changedSessionId) => {
        assert.equal(changedUserId, userId);
        assert.equal(changedSessionId, sessionId);
        const row = (await pool.query<{
          revision: string;
          tape_finalized: boolean;
          components: number;
        }>(
          `SELECT g.snapshot_revision::text AS revision,
                  EXISTS (
                    SELECT 1 FROM client_session_turn_tapes t
                     WHERE t.session_id=g.session_id AND t.user_id=$2
                       AND t.goal_id=g.goal_id AND t.finalized_at IS NOT NULL
                  ) AS tape_finalized,
                  (SELECT COUNT(*)::int FROM turn_tape_cost_components c
                    WHERE c.session_id=g.session_id AND c.user_id=$2) AS components
             FROM session_goals g WHERE g.session_id=$1`,
          [sessionId, userId],
        )).rows[0]!;
        observations.push({
          revision: row.revision,
          tapeFinalized: row.tape_finalized,
          components: row.components,
        });
      },
    });

    await observedBackend.upsertClientSession(mkSession({ id: sessionId, userId }));
    await pool.query(
      `INSERT INTO session_goals
         (session_id,goal_id,objective,status,active_started_at)
       VALUES ($1,$2,'验证实时 usage 快照','active',clock_timestamp())`,
      [sessionId, goalId],
    );
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 1,
      status: "completed",
      turnKey,
      text: "goal usage",
      createdAt: 1_783_944_000_000,
      goalId,
      goalStateRevision: 1,
      usage: { inputTokens: 5, outputTokens: 7 },
    });
    for (const part of tape.parts) {
      await observedBackend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }
    assert.equal((await observedBackend.finalizeLosslessTurnTape(userId, tape.finalize)).applied, "finalized");
    assert.deepEqual(observations, [{ revision: "2", tapeFinalized: true, components: 0 }]);

    assert.deepEqual(
      await observedBackend.appendCostCredits(
        "goal-live-cost", userId, "4", "ccb-live", null, null, turnKey,
      ),
      { applied: "patched" },
    );
    assert.deepEqual(observations, [
      { revision: "2", tapeFinalized: true, components: 0 },
      { revision: "3", tapeFinalized: true, components: 1 },
    ]);
    assert.deepEqual(
      await observedBackend.appendCostCredits(
        "goal-live-cost", userId, "4", "ccb-live", null, null, turnKey,
      ),
      { applied: "noop" },
    );
    assert.deepEqual(observations, [
      { revision: "2", tapeFinalized: true, components: 0 },
      { revision: "3", tapeFinalized: true, components: 1 },
      // Recovery replay repairs the window where the component committed but
      // the process died before its post-commit live notification, without
      // manufacturing another database revision.
      { revision: "3", tapeFinalized: true, components: 1 },
    ]);
  });

  maybe("multipart finalize hydrates every full detail and exact turn billing", async () => {
    const sessionId = "s-lossless1";
    const userId = "u-lossless";
    const turnKey = "a".repeat(64);
    const thinking = "思考😀".repeat(70_000);
    const answer = "完整回答".repeat(60_000);
    const toolOutput = "stdout\n".repeat(70_000);
    const toolInput = { command: "echo exact".repeat(40_000) };
    const child = "child-detail".repeat(50_000);
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));

    // Billing may arrive before the tape. The exact key parks well clear of any
    // GC window (24h keyless hard-delete / 7d unreachable expiry both杜绝误删
    // in-flight turns), then finalize must consume it atomically.
    assert.deepEqual(
      await backend.appendCostCredits("cost-before", userId, "7", "ccb-1", null, null, turnKey),
      { applied: "pending" },
    );
    assert.deepEqual(
      await backend.appendCostCredits("cost-before", userId, "07", "ccb-1", null, null, turnKey),
      { applied: "pending" },
    );
    await assert.rejects(
      backend.appendCostCredits("cost-before", userId, "8", "ccb-1", null, null, turnKey),
      /pending cost component refuses remapping/,
    );
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 1,
      status: "completed",
      turnKey,
      text: answer,
      thinkingText: thinking,
      createdAt: 1_783_944_000_000,
      requestId: "top-request",
      agentSessionId: "ccb-1",
      usage: { inputTokens: 10, outputTokens: 20 },
      tools: [{
        toolUseId: "tool-1",
        blockId: "tool-1",
        toolName: "Bash",
        inputJson: toolInput,
        inputPreview: "preview",
        output: toolOutput,
        isError: false,
        durationMs: 1,
        ts: 2,
        arrivedAt: 2,
      }],
      agentGroups: [{
        runId: "dlg-1",
        agentId: "reviewer",
        goal: "review",
        status: "ok",
        resultSummary: child,
        transcript: [{ kind: "thinking", text: child }, { kind: "text", text: child }],
        completedAt: 3,
      }],
    });
    assert.ok(tape.parts.length > 3);
    for (const part of tape.parts) {
      assert.deepEqual(
        await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes),
        { applied: "stored" },
      );
    }
    assert.deepEqual(
      await backend.finalizeLosslessTurnTape(userId, tape.finalize),
      { applied: "finalized", recordCount: 4, engineBillings: [] },
    );

    let hydrated = await backend.getClientSession(sessionId, userId);
    assert.ok(hydrated);
    const messages = hydrated.messages as MessageLike[];
    assert.equal(messages.find((m) => m.role === "thinking")?.text, thinking);
    const tool = messages.find((m) => m.role === "tool")!;
    assert.deepEqual(tool.inputJson, toolInput);
    assert.equal(tool.output, toolOutput);
    const group = messages.find((m) => m.role === "agent-group")!;
    assert.equal(group._resultPreview, child);
    assert.deepEqual(group.childBlocks, [
      { kind: "thinking", text: child },
      { kind: "text", text: child },
    ]);
    const assistant = messages.find((m) => m.role === "assistant")!;
    assert.equal(assistant.text, answer);
    // 跨层契约(前端同步权威传播 P2 的作证前提):complete anchor 的水合行必须带
    // `_turnTapeComplete:true` —— 前端只认此标记的行作"整 turn 已原子落库"证据。
    for (const role of ["assistant", "thinking", "tool"] as const) {
      assert.equal(messages.find((m) => m.role === role)?._turnTapeComplete, true,
        `complete-anchor 水合的 ${role} 行必须携带 _turnTapeComplete:true`);
    }
    assert.equal((assistant.usage as Record<string, unknown>).costCredits, "7");

    // The hot session only stores small refs; canonical bytes remain intact
    // in content-addressed part rows.
    const hot = await pool.query<{ messages: string }>(
      "SELECT messages FROM client_sessions WHERE id=$1 AND user_id=$2",
      [sessionId, userId],
    );
    assert.ok(Buffer.byteLength(hot.rows[0]!.messages, "utf8") < 16 * 1024);
    assert.doesNotMatch(hot.rows[0]!.messages, /完整回答完整回答完整回答/);
    const hotAnchors = JSON.parse(hot.rows[0]!.messages) as MessageLike[];
    assert.equal(hotAnchors.length, 1, "one constant-size hot anchor represents the whole turn");
    assert.equal(hotAnchors[0]!._turnTapeComplete, true);
    assert.equal(hotAnchors[0]!._turnTapeRecordCount, 4);
    // 2026-07-16 起:原始分片(脱敏前 payload)随 finalize 一律清除——records 才是
    // 脱敏后的持久权威,上文水合断言已证明细节完整;parts 留存即隐私偏差+双份存储。
    const rawParts = await pool.query(
      `SELECT 1 FROM client_session_turn_tape_parts
        WHERE session_id=$1 AND user_id=$2`,
      [sessionId, userId],
    );
    assert.equal(rawParts.rowCount, 0, "finalize 后原始分片必须被清除");

    // A browser may immediately PUT the fully hydrated GET expansion back.
    // Expanded rows are read-only records and must not be copied into the
    // hot JSON tail; otherwise one refresh would defeat out-of-line storage.
    const hydratedReadSyncedAt = hydrated.updatedAt;
    assert.equal(
      await backend.upsertClientSession(
        mkSession({
          id: sessionId,
          userId,
          createdAt: hydrated.createdAt,
          lastAt: hydrated.lastAt,
          updatedAt: hydratedReadSyncedAt,
          messages: hydrated.messages,
        }),
        hydratedReadSyncedAt,
      ),
      "applied",
    );
    const hotAfterReadPut = await pool.query<{ messages: string }>(
      "SELECT messages FROM client_sessions WHERE id=$1 AND user_id=$2",
      [sessionId, userId],
    );
    assert.equal((JSON.parse(hotAfterReadPut.rows[0]!.messages) as MessageLike[]).length, 1);
    hydrated = await backend.getClientSession(sessionId, userId);
    assert.ok(hydrated);
    assert.equal((hydrated.messages as MessageLike[]).find((m) => m.role === "assistant")?.text, answer);

    // A later browser PUT contains only its streamed placeholders. The
    // tape-backed server refs must win by semantic role/blockId/runId and
    // remain hydratable; otherwise a routine sync would recreate the exact
    // "reply disappears after relogin" failure.
    const syncedAt = hydrated.updatedAt;
    assert.equal(
      await backend.upsertClientSession(
        mkSession({
          id: sessionId,
          userId,
          createdAt: hydrated.createdAt,
          lastAt: hydrated.lastAt,
          updatedAt: syncedAt,
          messages: [
            { id: "m-think", role: "thinking", text: "placeholder", ts: 1 },
            { id: "m-tool", role: "tool", text: "placeholder", toolName: "Bash", blockId: "tool-1", ts: 2 },
            {
              id: "m-group",
              role: "agent-group",
              text: "review",
              ts: 3,
              _delegateRunId: "dlg-1",
              childBlocks: [{ kind: "text", text: "placeholder" }],
            },
            { id: "m-answer", role: "assistant", text: "placeholder", ts: 4 },
          ],
        }),
        syncedAt,
      ),
      "applied",
    );
    hydrated = await backend.getClientSession(sessionId, userId);
    assert.ok(hydrated);
    assert.equal((hydrated.messages as MessageLike[]).filter((m) => m.role === "thinking").length, 1);
    assert.equal((hydrated.messages as MessageLike[]).find((m) => m.role === "thinking")?.text, thinking);
    assert.equal((hydrated.messages as MessageLike[]).filter((m) => m.role === "tool").length, 1);
    assert.equal((hydrated.messages as MessageLike[]).find((m) => m.role === "tool")?.output, toolOutput);
    assert.equal((hydrated.messages as MessageLike[]).filter((m) => m.role === "agent-group").length, 1);
    assert.equal((hydrated.messages as MessageLike[]).filter((m) => m.role === "assistant").length, 1);
    assert.equal((hydrated.messages as MessageLike[]).find((m) => m.role === "assistant")?.text, answer);
    const beforeLateCostSeq = Math.max(
      ...(hydrated.messages as MessageLike[]).map((m) => typeof m._seq === "number" ? m._seq : 0),
    );

    // Late normal + delegate components join this exact leader turn and sum;
    // idempotent retry cannot remap or change a component's amount.
    assert.deepEqual(
      await backend.appendCostCredits("cost-late", userId, "5", "ccb-1", null, null, turnKey),
      { applied: "patched" },
    );
    const costDelta = await backend.getClientSessionPartial(sessionId, userId, beforeLateCostSeq, {
      sinceHistoryRevision: hydrated.historyRevision,
    });
    assert.ok(costDelta?.isPartial);
    const deltaAssistant = (costDelta.messages as MessageLike[]).find((m) => m.role === "assistant");
    assert.ok(deltaAssistant, "late exact cost must bump the billing anchor sequence");
    assert.equal((deltaAssistant.usage as Record<string, unknown>).costCredits, "12");
    assert.deepEqual(
      await backend.appendCostCredits(
        "cost-delegate",
        userId,
        "3",
        "ccb-child",
        sessionId,
        "reviewer",
        "b".repeat(64),
        turnKey,
      ),
      { applied: "patched" },
    );
    assert.deepEqual(
      await backend.appendCostCredits(
        "cost-delegate",
        userId,
        "3",
        "ccb-child",
        sessionId,
        "reviewer",
        "b".repeat(64),
        turnKey,
      ),
      { applied: "noop" },
    );
    await assert.rejects(
      backend.appendCostCredits(
        "cost-delegate",
        userId,
        "4",
        "ccb-child",
        sessionId,
        "reviewer",
        "b".repeat(64),
        turnKey,
      ),
      /refuses remapping/,
    );
    hydrated = await backend.getClientSession(sessionId, userId);
    const billed = (hydrated!.messages as MessageLike[]).find((m) => m.role === "assistant")!;
    assert.equal((billed.usage as Record<string, unknown>).costCredits, "15");
    assert.deepEqual((billed.usage as Record<string, unknown>).delegates, [
      { agentId: "reviewer", costCredits: "3" },
    ]);
    const components = await pool.query(
      "SELECT 1 FROM turn_tape_cost_components WHERE user_id=$1",
      [userId],
    );
    assert.equal(components.rowCount, 3);
  });

  maybe("GC 对带 key pending:24h 硬删不碰;tape 迟到窗口(7d)内保留", async () => {
    // 2026-07-16 起语义从"永不删"改为**有界**:tape 经 fsync 重试队列分钟-小时级必达,
    // 7d 后仍无任何 finalized tape 可达的行是死重(生产曾滞留 300 行),由
    // pendingUnreachableExpired 分支清除(见 lossless 收尾闭合套件)。本用例守住
    // 窗口内不误删:2d 龄 + 无 tape → 24h 硬删(keyless 专属)与不可达清除都不得碰它。
    const userId = "u-retain";
    const turnKey = "c".repeat(64);
    await backend.appendCostCredits("retain-cost", userId, "9", null, null, null, turnKey);
    await pool.query(
      "UPDATE pending_usage_patches SET created_at=$1 WHERE request_id=$2 AND user_id=$3",
      [Date.now() - 2 * 24 * 60 * 60_000, "retain-cost", userId],
    );
    const stats = await backend.sweepUsageAggregationGc(Date.now());
    assert.equal(stats.pendingExpired, 0);
    assert.equal(stats.pendingUnreachableExpired, 0, "7d 窗口内的不可达行不得清除");
    const retained = await pool.query(
      "SELECT cost_credits FROM pending_usage_patches WHERE request_id=$1 AND user_id=$2",
      ["retain-cost", userId],
    );
    assert.equal(retained.rowCount, 1);
  });

  maybe("ledger-atomic pending remains refresh-visible after tape finalize and reconciles without double count", async () => {
    const sessionId = "s-cost-atomic";
    const userId = "c:42";
    const turnKey = "d".repeat(64);
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 1,
      status: "completed",
      turnKey,
      text: "atomic cost answer",
      createdAt: 1_783_944_000_000,
    });
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }
    await backend.finalizeLosslessTurnTape(userId, tape.finalize);

    // Simulates settleUsageAndLedger committing the debit+pending row, then
    // the egress process crashing before appendCostCredits can run.
    await pool.query(
      `INSERT INTO pending_usage_patches
         (request_id,user_id,session_id,turn_key,cost_credits)
       VALUES ($1,$2,$3,$4,$5)`,
      ["atomic-cost", userId, "ccb-atomic", turnKey, "11"],
    );
    let hydrated = await backend.getClientSession(sessionId, userId);
    let assistant = (hydrated!.messages as MessageLike[]).find((m) => m.role === "assistant")!;
    assert.equal((assistant.usage as Record<string, unknown>).costCredits, "11");

    assert.deepEqual(
      await backend.appendCostCredits(
        "atomic-cost", userId, "11", "ccb-atomic", null, null, turnKey,
      ),
      { applied: "patched" },
    );
    assert.equal(
      (await pool.query(
        "SELECT 1 FROM pending_usage_patches WHERE request_id=$1 AND user_id=$2",
        ["atomic-cost", userId],
      )).rowCount,
      0,
    );
    hydrated = await backend.getClientSession(sessionId, userId);
    assistant = (hydrated!.messages as MessageLike[]).find((m) => m.role === "assistant")!;
    assert.equal((assistant.usage as Record<string, unknown>).costCredits, "11");
  });

  maybe("rolling v1 ACK-loss replay upgrades hot legacy rows to one v2 tape without duplicates", async () => {
    const sessionId = "s-rolling-v1-v2";
    const userId = "u-rolling";
    const turnKey = "e".repeat(64);
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const prefix = `srv-${sessionId}-main-t1`;
    await backend.appendServerAuthoredMessage(sessionId, userId, {
      id: `${prefix}-thinking`, role: "thinking", text: "legacy thought", ts: 1,
    });
    await backend.appendServerAuthoredMessage(sessionId, userId, {
      id: `${prefix}-tool-tool-1`, role: "tool", text: "legacy tool", blockId: "tool-1", ts: 2,
    });
    await backend.appendServerAuthoredMessage(sessionId, userId, {
      id: prefix, role: "assistant", text: "legacy answer", ts: 3,
    });
    const beforeUpgrade = await backend.getClientSession(sessionId, userId);
    assert.ok(beforeUpgrade);
    const beforeUpgradeMaxSeq = Math.max(...(beforeUpgrade.messages as MessageLike[]).map(
      (message) => typeof message._seq === "number" ? message._seq : 0,
    ));
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 1,
      status: "completed",
      turnKey,
      text: "exact v2 answer",
      thinkingText: "exact v2 thought",
      createdAt: 3,
      tools: [{
        toolUseId: "tool-1",
        blockId: "tool-1",
        toolName: "Bash",
        inputJson: { command: "printf exact" },
        inputPreview: "printf exact",
        output: "exact v2 tool",
        isError: false,
        durationMs: 1,
        ts: 2,
        arrivedAt: 2,
      }],
    });
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }
    assert.deepEqual(
      await backend.finalizeLosslessTurnTape(userId, tape.finalize),
      { applied: "finalized", recordCount: 3, engineBillings: [] },
    );
    const repaired = await backend.getClientSessionPartial(
      sessionId,
      userId,
      beforeUpgradeMaxSeq,
      { sinceHistoryRevision: beforeUpgrade.historyRevision },
    );
    assert.ok(repaired);
    assert.equal(repaired.isPartial, false, "legacy substitute removal must force a full repair");
    assert.equal(
      repaired.historyRevision,
      (beforeUpgrade.historyRevision ?? 0) + 2,
      "Phase A visibility and Phase B exact-record publication each advance identity once",
    );
    const hot = await pool.query<{ messages: string }>(
      "SELECT messages FROM client_sessions WHERE id=$1 AND user_id=$2",
      [sessionId, userId],
    );
    assert.equal((JSON.parse(hot.rows[0]!.messages) as MessageLike[]).length, 1);
    const hydrated = await backend.getClientSession(sessionId, userId);
    const messages = hydrated!.messages as MessageLike[];
    assert.equal(messages.filter((m) => m.role === "thinking").length, 1);
    assert.equal(messages.filter((m) => m.role === "tool").length, 1);
    assert.equal(messages.filter((m) => m.role === "assistant").length, 1);
    assert.equal(messages.find((m) => m.role === "thinking")?.text, "exact v2 thought");
    assert.equal(messages.find((m) => m.role === "tool")?.output, "exact v2 tool");
    assert.equal(messages.find((m) => m.role === "assistant")?.text, "exact v2 answer");
  });

  maybe("post-terminal Bash tail continuation survives relogin and updates the owning tool exactly", async () => {
    const sessionId = "s-lossless-bash-tail";
    const userId = "u-lossless-bash-tail";
    const originalTurnKey = "f".repeat(64);
    const continuationTurnKey = "9".repeat(64);
    const rawTail = {
      type: "system",
      subtype: "bash_output_tail",
      tool_use_id: "tool-bg",
      tail: "后台命令迟到的完整 stdout\u0000\n第二行😀\\u0000\ud800",
      total_bytes: 45,
      truncated_head: false,
      future_exact_field: { nested: ["逐字", "保留"] },
    };
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));

    const original = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 1,
      status: "completed",
      turnKey: originalTurnKey,
      text: "先返回主回复",
      createdAt: 1_783_944_000_000,
      tools: [{
        toolUseId: "tool-bg",
        blockId: "tool-bg",
        toolName: "Bash",
        inputJson: { command: "long-running-command" },
        inputPreview: "long-running-command",
        output: "命令仍在后台运行",
        isError: false,
        durationMs: 1,
        ts: 1_783_944_000_001,
        arrivedAt: 1_783_944_000_001,
      }],
      runtimeEvents: [{
        ordinal: 1,
        observedAt: 1_783_944_000_002,
        source: "ccb",
        payload: { type: "stream_event", hidden_blob: "x".repeat(64 * 1024) },
      }],
    });
    for (const part of original.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }
    assert.deepEqual(
      await backend.finalizeLosslessTurnTape(userId, original.finalize),
      { applied: "finalized", recordCount: 3, engineBillings: [] },
    );

    const continuation = buildTape({
      sessionId,
      agentId: "tail_deadbeef",
      turnIndex: 2,
      status: "completed",
      turnKey: continuationTurnKey,
      continuationOfTurnKey: originalTurnKey,
      text: "",
      createdAt: 1_783_944_000_100,
      runtimeEvents: [
        {
          ordinal: 99,
          observedAt: 1_783_944_000_100,
          source: "ccb",
          payload: rawTail,
        },
        {
          ordinal: 100,
          observedAt: 1_783_944_000_101,
          source: "codex-jsonrpc",
          payload: {
            method: "item/completed",
            params: {
              type: "system",
              subtype: "bash_output_tail",
              tool_use_id: "tool-bg",
              tail: "nested marker must not win",
              total_bytes: 999_999,
            },
            unicodeNoise: "nul=\u0000 surrogate=\ud800 literal=\\u0000",
          },
        },
      ],
    });
    for (const part of continuation.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }
    assert.deepEqual(
      await backend.finalizeLosslessTurnTape(userId, continuation.finalize),
      { applied: "finalized", recordCount: 2, engineBillings: [] },
    );

    const hydrated = await backend.getClientSession(sessionId, userId);
    assert.ok(hydrated);
    const messages = hydrated.messages as MessageLike[];
    const tool = messages.find((message) => message.role === "tool" && message.blockId === "tool-bg");
    assert.ok(tool);
    assert.deepEqual(tool.bashTail, {
      tail: rawTail.tail,
      totalBytes: rawTail.total_bytes,
      truncatedHead: false,
    });
    const runtime = messages.find((message) =>
      message.role === "runtime-event" &&
      (message._runtimeEvent as { subtype?: string } | undefined)?.subtype === "bash_output_tail");
    assert.ok(runtime, "continuation raw event remains reload-visible, not only reduced into bashTail");
    assert.deepEqual(runtime._runtimeEvent, rawTail);
    assert.equal(runtime._continuationOfTurnKey, originalTurnKey);
    assert.equal(messages.filter((message) => message.role === "assistant").length, 1,
      "runtime continuation must not invent or duplicate a visible assistant reply");

    const timeline = await backend.getClientSession(sessionId, userId, { view: "timeline" });
    assert.ok(timeline);
    const timelineMessages = timeline.messages as MessageLike[];
    const visibleTimeline = browserVisibleTimeline(timelineMessages);
    assert.equal(visibleTimeline.some((message) => message.role === "runtime-event"), false);
    assert.equal(visibleTimeline.filter((message) => message.role === "assistant").length, 1);
    assert.equal(visibleTimeline.filter((message) => message.role === "tool").length, 1);
    const tailAuxiliary = timelineMessages.find((message) =>
      message._timelineAuxiliary === "bash-tail" && message._runtimeEvent !== undefined);
    assert.ok(tailAuxiliary, "exact tail travels only as hidden ToolCard reconciliation evidence");
    assert.deepEqual(tailAuxiliary._runtimeEvent, rawTail);
    assert.equal(timelineMessages.some((message) => message._turnTapeProcess === true), false);
    assert.equal(timelineMessages.every((message) => message._timelineRecord === true), true);

    const originalSeq = Math.min(...timelineMessages.flatMap((message) =>
      typeof message._seq === "number" ? [message._seq] : []));
    const incremental = await backend.getClientSessionPartial(
      sessionId,
      userId,
      originalSeq,
      { view: "timeline", sinceHistoryRevision: timeline.historyRevision },
    );
    assert.equal(incremental?.isPartial, false,
      "timeline refreshes replace only the newest unified page, never a semantic subset");
    assert.equal((incremental!.messages as MessageLike[]).some((message) => message.role === "tool"), true);
    assert.equal((incremental.messages as MessageLike[]).some(
      (message) => message._turnTapeId === continuation.finalize.tapeId &&
        message._timelineAuxiliary === "bash-tail" && message._runtimeEvent !== undefined,
    ), true, "refresh returns exact hidden tail evidence, not a synthetic visible patch");
  });

  maybe("partially staged format-2 tapes convert from immutable parts and finalize as exact format 3", async () => {
    const previousBatching = process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING;
    const sessionId = "s-lossless-runtime-batch-convert";
    const userId = "u-lossless-runtime-batch-convert";
    const runtimeEvents = Array.from({ length: 260 }, (_, ordinal) => ({
      ordinal: ordinal + 1,
      observedAt: 1_783_944_050_000 + ordinal,
      source: "gateway",
      payload: { type: "raw-progress", ordinal, exact: `value-${ordinal}` },
    }));
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 1,
      status: "completed",
      turnKey: "7".repeat(64),
      text: "visible answer after format conversion",
      createdAt: 1_783_944_050_000,
      runtimeEvents,
    });
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }

    process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING = "0";
    try {
      await pool.query(`
        CREATE OR REPLACE FUNCTION oc_test_fail_partial_format_two()
        RETURNS TRIGGER LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.tape_id='${tape.finalize.tapeId}' AND NEW.ordinal=129 THEN
            RAISE EXCEPTION 'leave a committed format-2 batch';
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER trg_oc_test_fail_partial_format_two
        BEFORE INSERT ON client_session_turn_tape_records
        FOR EACH ROW EXECUTE FUNCTION oc_test_fail_partial_format_two();
      `);
      await assert.rejects(
        backend.finalizeLosslessTurnTape(userId, tape.finalize),
        /leave a committed format-2 batch/,
      );
      assert.deepEqual(
        (await pool.query<{ record_storage_format: number; records: string; finalized: boolean }>(
          `SELECT t.record_storage_format,COUNT(r.*)::text AS records,
                  t.finalized_at IS NOT NULL AS finalized
             FROM client_session_turn_tapes t
             LEFT JOIN client_session_turn_tape_records r
               ON r.session_id=t.session_id AND r.user_id=t.user_id AND r.tape_id=t.tape_id
            WHERE t.session_id=$1 AND t.user_id=$2 AND t.tape_id=$3
            GROUP BY t.record_storage_format,t.finalized_at`,
          [sessionId, userId, tape.finalize.tapeId],
        )).rows[0],
        { record_storage_format: 2, records: "128", finalized: false },
      );
      await pool.query(
        `INSERT INTO client_session_turn_tape_model_records
           (session_id,user_id,tape_id,physical_ordinal,logical_ordinal,msg_id,role,
            semantic_text,token_estimate,ts,client_message_id)
         SELECT session_id,user_id,tape_id,ordinal,0,msg_id,'assistant',
                'conversion rollback sentinel',1,ts,NULL
           FROM client_session_turn_tape_records
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3 AND ordinal=0`,
        [sessionId, userId, tape.finalize.tapeId],
      );

      await pool.query(`
        DROP TRIGGER trg_oc_test_fail_partial_format_two
          ON client_session_turn_tape_records;
        DROP FUNCTION oc_test_fail_partial_format_two();
        CREATE OR REPLACE FUNCTION oc_test_fail_format_conversion()
        RETURNS TRIGGER LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.tape_id='${tape.finalize.tapeId}'
             AND OLD.record_storage_format=2 AND NEW.record_storage_format=3 THEN
            RAISE EXCEPTION 'roll back format conversion';
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER trg_oc_test_fail_format_conversion
        BEFORE UPDATE OF record_storage_format ON client_session_turn_tapes
        FOR EACH ROW EXECUTE FUNCTION oc_test_fail_format_conversion();
      `);
      process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING = "1";
      await assert.rejects(
        backend.finalizeLosslessTurnTape(userId, tape.finalize),
        /roll back format conversion/,
      );
      assert.deepEqual(
        (await pool.query<{
          record_storage_format: number;
          records: string;
          models: string;
          parts: string;
        }>(
          `SELECT t.record_storage_format,COUNT(DISTINCT r.ordinal)::text AS records,
                  COUNT(DISTINCT m.logical_ordinal)::text AS models,
                  COUNT(DISTINCT p.part_index)::text AS parts
             FROM client_session_turn_tapes t
             LEFT JOIN client_session_turn_tape_records r
               ON r.session_id=t.session_id AND r.user_id=t.user_id AND r.tape_id=t.tape_id
             LEFT JOIN client_session_turn_tape_model_records m
               ON m.session_id=t.session_id AND m.user_id=t.user_id AND m.tape_id=t.tape_id
             LEFT JOIN client_session_turn_tape_parts p
               ON p.session_id=t.session_id AND p.user_id=t.user_id AND p.tape_id=t.tape_id
            WHERE t.session_id=$1 AND t.user_id=$2 AND t.tape_id=$3
            GROUP BY t.record_storage_format`,
          [sessionId, userId, tape.finalize.tapeId],
        )).rows[0],
        { record_storage_format: 2, records: "128", models: "1", parts: "1" },
      );
      await pool.query(`
        DROP TRIGGER trg_oc_test_fail_format_conversion
          ON client_session_turn_tapes;
        DROP FUNCTION oc_test_fail_format_conversion();
      `);
      assert.deepEqual(
        await backend.finalizeLosslessTurnTape(userId, tape.finalize),
        { applied: "finalized", recordCount: 4, engineBillings: [] },
      );
      assert.deepEqual(
        (await pool.query<{ record_storage_format: number; records: string; finalized: boolean }>(
          `SELECT t.record_storage_format,COUNT(r.*)::text AS records,
                  t.finalized_at IS NOT NULL AS finalized
             FROM client_session_turn_tapes t
             LEFT JOIN client_session_turn_tape_records r
               ON r.session_id=t.session_id AND r.user_id=t.user_id AND r.tape_id=t.tape_id
            WHERE t.session_id=$1 AND t.user_id=$2 AND t.tape_id=$3
            GROUP BY t.record_storage_format,t.finalized_at`,
          [sessionId, userId, tape.finalize.tapeId],
        )).rows[0],
        { record_storage_format: 3, records: "4", finalized: true },
      );
      const exact = await backend.getClientSession(sessionId, userId);
      assert.ok(exact);
      assert.deepEqual(
        (exact.messages as MessageLike[])
          .filter((message) => message.role === "runtime-event")
          .map((message) => message._runtimeEvent),
        runtimeEvents.map((event) => event.payload),
      );
      assert.equal(
        (exact.messages as MessageLike[]).find((message) => message.role === "assistant")?.text,
        "visible answer after format conversion",
      );
    } finally {
      if (previousBatching === undefined) Reflect.deleteProperty(process.env, "LOSSLESS_TURN_TAPE_RUNTIME_BATCHING");
      else process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING = previousBatching;
      await pool.query(`
        DROP TRIGGER IF EXISTS trg_oc_test_fail_partial_format_two
          ON client_session_turn_tape_records;
        DROP FUNCTION IF EXISTS oc_test_fail_partial_format_two();
        DROP TRIGGER IF EXISTS trg_oc_test_fail_format_conversion
          ON client_session_turn_tapes;
        DROP FUNCTION IF EXISTS oc_test_fail_format_conversion();
      `);
    }
  });

  maybe("a stale format-2 writer is fenced before its next batch after a format-3 claim", async () => {
    const previousBatching = process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING;
    const sessionId = "s-lossless-runtime-batch-stale-writer";
    const userId = "u-lossless-runtime-batch-stale-writer";
    const advisoryKey = 784_509_237;
    const runtimeEvents = Array.from({ length: 260 }, (_, ordinal) => ({
      ordinal: ordinal + 1,
      observedAt: 1_783_944_060_000 + ordinal,
      source: "gateway",
      payload: { type: "stale-writer-progress", ordinal },
    }));
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 1,
      status: "completed",
      turnKey: "4".repeat(64),
      text: "visible answer after stale writer fencing",
      createdAt: 1_783_944_060_000,
      runtimeEvents,
    });
    const staleBackend = createPgSessionsBackend(pool, { expectedGeneration: GENERATION });
    const convertingBackend = createPgSessionsBackend(pool, { expectedGeneration: GENERATION });
    const locker = await pool.connect();
    let staleFinalize: Promise<unknown> | null = null;
    let convertingFinalize: Promise<unknown> | null = null;
    let completedBatches = 0;
    let markStaleBatchCommitted!: () => void;
    const staleBatchCommitted = new Promise<void>((resolve) => {
      markStaleBatchCommitted = resolve;
    });
    let resumeStaleAfterConversion!: () => void;
    const conversionStaged = new Promise<void>((resolve) => {
      resumeStaleAfterConversion = resolve;
    });
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }

    process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING = "0";
    try {
      // Phase A also locks this header before the format claim. Observing a
      // queued header query alone cannot identify the claimant's phase.
      // Pause between committed batches, not on scheduler/lock FIFO timing.
      const afterStageBatch = async () => {
        const batch = ++completedBatches;
        assert.ok(batch <= 2, "the stale writer must not commit a second batch");
        const observed = (await pool.query<{
          record_storage_format: number;
          records: string;
          finalized: boolean;
        }>(
          `SELECT t.record_storage_format,COUNT(r.*)::text AS records,
                  t.finalized_at IS NOT NULL AS finalized
             FROM client_session_turn_tapes t
             LEFT JOIN client_session_turn_tape_records r
               ON r.session_id=t.session_id AND r.user_id=t.user_id AND r.tape_id=t.tape_id
            WHERE t.session_id=$1 AND t.user_id=$2 AND t.tape_id=$3
            GROUP BY t.record_storage_format,t.finalized_at`,
          [sessionId, userId, tape.finalize.tapeId],
        )).rows[0];
        if (batch === 1) {
          assert.deepEqual(observed, {
            record_storage_format: 2,
            records: String(LOSSLESS_TURN_RECORD_STAGE_BATCH_SIZE),
            finalized: false,
          });
          markStaleBatchCommitted();
          await conversionStaged;
        } else {
          try {
            assert.deepEqual(observed, {
              record_storage_format: 3,
              records: "4",
              finalized: false,
            });
          } finally {
            resumeStaleAfterConversion();
          }
          assert.ok(staleFinalize);
          await Promise.allSettled([staleFinalize]);
        }
      };
      await locker.query("SELECT pg_advisory_lock($1)", [advisoryKey]);
      await pool.query(`
        CREATE OR REPLACE FUNCTION oc_test_pause_stale_format_two()
        RETURNS TRIGGER LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.tape_id='${tape.finalize.tapeId}' AND NEW.ordinal=0 THEN
            PERFORM pg_advisory_xact_lock(${advisoryKey});
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER trg_oc_test_pause_stale_format_two
        BEFORE INSERT ON client_session_turn_tape_records
        FOR EACH ROW EXECUTE FUNCTION oc_test_pause_stale_format_two();
      `);

      staleFinalize = staleBackend.finalizeLosslessTurnTape(userId, tape.finalize, { afterStageBatch });
      for (let attempt = 0; attempt < 100; attempt++) {
        const waiting = Number((await pool.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM pg_locks
            WHERE locktype='advisory' AND granted=FALSE AND objid=$1`,
          [advisoryKey],
        )).rows[0]!.count);
        if (waiting > 0) break;
        if (attempt === 99) assert.fail("stale writer did not reach the advisory barrier");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      await locker.query("SELECT pg_advisory_unlock($1)", [advisoryKey]);
      await Promise.race([
        staleBatchCommitted,
        staleFinalize.then(() => assert.fail("stale writer finished before the first-batch barrier")),
      ]);
      process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING = "1";
      convertingFinalize = convertingBackend.finalizeLosslessTurnTape(userId, tape.finalize, { afterStageBatch });
      const [staleResult, convertingResult] = await Promise.allSettled([
        staleFinalize,
        convertingFinalize,
      ]);
      assert.equal(staleResult.status, "rejected");
      assert.match(
        (staleResult as PromiseRejectedResult).reason.message,
        /materialization format changed during staging/,
      );
      assert.deepEqual(convertingResult, {
        status: "fulfilled",
        value: { applied: "finalized", recordCount: 4, engineBillings: [] },
      });
      assert.deepEqual(
        (await pool.query<{ record_storage_format: number; records: string }>(
          `SELECT t.record_storage_format,COUNT(r.*)::text AS records
             FROM client_session_turn_tapes t
             LEFT JOIN client_session_turn_tape_records r
               ON r.session_id=t.session_id AND r.user_id=t.user_id AND r.tape_id=t.tape_id
            WHERE t.session_id=$1 AND t.user_id=$2 AND t.tape_id=$3
            GROUP BY t.record_storage_format`,
          [sessionId, userId, tape.finalize.tapeId],
        )).rows[0],
        { record_storage_format: 3, records: "4" },
      );
    } finally {
      resumeStaleAfterConversion();
      await locker.query("SELECT pg_advisory_unlock($1)", [advisoryKey]).catch(() => undefined);
      locker.release();
      await Promise.allSettled(
        [staleFinalize, convertingFinalize].filter((promise): promise is Promise<unknown> =>
          promise !== null),
      );
      if (previousBatching === undefined) Reflect.deleteProperty(process.env, "LOSSLESS_TURN_TAPE_RUNTIME_BATCHING");
      else process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING = previousBatching;
      await pool.query(`
        DROP TRIGGER IF EXISTS trg_oc_test_pause_stale_format_two
          ON client_session_turn_tape_records;
        DROP FUNCTION IF EXISTS oc_test_pause_stale_format_two();
      `);
    }
  });

  maybe("a format-3 pin survives a failed stage and ignores a later flag disable", async () => {
    const previousBatching = process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING;
    const sessionId = "s-lossless-runtime-batch-pin";
    const userId = "u-lossless-runtime-batch-pin";
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 1,
      status: "completed",
      turnKey: "6".repeat(64),
      text: "pinned answer",
      createdAt: 1_783_944_075_000,
      runtimeEvents: Array.from({ length: 8 }, (_, ordinal) => ({
        ordinal,
        observedAt: 1_783_944_075_000 + ordinal,
        source: "gateway",
        payload: { type: "pinned-progress", ordinal },
      })),
    });
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }

    process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING = "1";
    try {
      await pool.query(`
        CREATE OR REPLACE FUNCTION oc_test_fail_pinned_format_three()
        RETURNS TRIGGER LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.tape_id='${tape.finalize.tapeId}' THEN
            RAISE EXCEPTION 'fail after format-3 pin';
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER trg_oc_test_fail_pinned_format_three
        BEFORE INSERT ON client_session_turn_tape_records
        FOR EACH ROW EXECUTE FUNCTION oc_test_fail_pinned_format_three();
      `);
      await assert.rejects(
        backend.finalizeLosslessTurnTape(userId, tape.finalize),
        /fail after format-3 pin/,
      );
      assert.deepEqual(
        (await pool.query<{ record_storage_format: number; records: string }>(
          `SELECT t.record_storage_format,COUNT(r.*)::text AS records
             FROM client_session_turn_tapes t
             LEFT JOIN client_session_turn_tape_records r
               ON r.session_id=t.session_id AND r.user_id=t.user_id AND r.tape_id=t.tape_id
            WHERE t.session_id=$1 AND t.user_id=$2 AND t.tape_id=$3
            GROUP BY t.record_storage_format`,
          [sessionId, userId, tape.finalize.tapeId],
        )).rows[0],
        { record_storage_format: 3, records: "0" },
      );
      await pool.query(`
        DROP TRIGGER trg_oc_test_fail_pinned_format_three
          ON client_session_turn_tape_records;
        DROP FUNCTION oc_test_fail_pinned_format_three();
      `);
      process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING = "0";
      assert.deepEqual(
        await backend.finalizeLosslessTurnTape(userId, tape.finalize),
        { applied: "finalized", recordCount: 2, engineBillings: [] },
      );
      assert.equal(
        (await pool.query<{ record_storage_format: number }>(
          `SELECT record_storage_format FROM client_session_turn_tapes
            WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
          [sessionId, userId, tape.finalize.tapeId],
        )).rows[0]!.record_storage_format,
        3,
      );
    } finally {
      if (previousBatching === undefined) Reflect.deleteProperty(process.env, "LOSSLESS_TURN_TAPE_RUNTIME_BATCHING");
      else process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING = previousBatching;
      await pool.query(`
        DROP TRIGGER IF EXISTS trg_oc_test_fail_pinned_format_three
          ON client_session_turn_tape_records;
        DROP FUNCTION IF EXISTS oc_test_fail_pinned_format_three();
      `);
    }
  });

  maybe("a finalized format-2 tape remains immutable when batching is later enabled", async () => {
    const previousBatching = process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING;
    const sessionId = "s-lossless-finalized-format-two";
    const userId = "u-lossless-finalized-format-two";
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 1,
      status: "completed",
      turnKey: "5".repeat(64),
      text: "immutable format two",
      createdAt: 1_783_944_087_000,
      runtimeEvents: Array.from({ length: 8 }, (_, ordinal) => ({
        ordinal,
        observedAt: 1_783_944_087_000 + ordinal,
        source: "gateway",
        payload: { type: "legacy-progress", ordinal },
      })),
    });
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }

    process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING = "0";
    try {
      assert.equal((await backend.finalizeLosslessTurnTape(userId, tape.finalize)).applied, "finalized");
      process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING = "1";
      assert.deepEqual(
        await backend.finalizeLosslessTurnTape(userId, tape.finalize),
        { applied: "idempotent", recordCount: 9, engineBillings: [] },
      );
      assert.deepEqual(
        (await pool.query<{ record_storage_format: number; records: string; parts: string }>(
          `SELECT t.record_storage_format,COUNT(DISTINCT r.ordinal)::text AS records,
                  COUNT(DISTINCT p.part_index)::text AS parts
             FROM client_session_turn_tapes t
             LEFT JOIN client_session_turn_tape_records r
               ON r.session_id=t.session_id AND r.user_id=t.user_id AND r.tape_id=t.tape_id
             LEFT JOIN client_session_turn_tape_parts p
               ON p.session_id=t.session_id AND p.user_id=t.user_id AND p.tape_id=t.tape_id
            WHERE t.session_id=$1 AND t.user_id=$2 AND t.tape_id=$3
            GROUP BY t.record_storage_format`,
          [sessionId, userId, tape.finalize.tapeId],
        )).rows[0],
        { record_storage_format: 2, records: "9", parts: "0" },
      );
    } finally {
      if (previousBatching === undefined) Reflect.deleteProperty(process.env, "LOSSLESS_TURN_TAPE_RUNTIME_BATCHING");
      else process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING = previousBatching;
    }
  });

  maybe("runtime-event batches reduce physical rows but exact hydration restores every logical payload", async () => {
    const previousBatching = process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING;
    process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING = "1";
    try {
      const sessionId = "s-lossless-runtime-batch";
      const userId = "u-lossless-runtime-batch";
      await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
      const runtimeEvents = Array.from({ length: 8 }, (_, ordinal) => ({
        ordinal,
        observedAt: 1_783_944_100_000 + ordinal,
        source: "gateway",
        payload: { type: "raw-progress", ordinal, exact: `value-${ordinal}` },
      }));
      const tape = buildTape({
        sessionId,
        agentId: "main",
        turnIndex: 1,
        status: "completed",
        turnKey: "8".repeat(64),
        text: "visible answer",
        createdAt: 1_783_944_100_000,
        runtimeEvents,
      });
      for (const part of tape.parts) {
        await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
      }
      assert.deepEqual(
        await backend.finalizeLosslessTurnTape(userId, tape.finalize),
        { applied: "finalized", recordCount: 2, engineBillings: [] },
        "one physical runtime batch plus one assistant row",
      );
      const physical = await pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM client_session_turn_tape_records
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
        [sessionId, userId, tape.finalize.tapeId],
      );
      assert.equal(Number(physical.rows[0]!.count), 2);

      const exact = await backend.getClientSession(sessionId, userId);
      assert.ok(exact);
      const exactMessages = exact.messages as MessageLike[];
      const runtime = exactMessages.filter((message) => message.role === "runtime-event");
      assert.equal(runtime.length, 8);
      assert.deepEqual(
        runtime.map((message) => message._runtimeEvent),
        runtimeEvents.map((event) => event.payload),
      );
      assert.ok(runtime.every((message) => message._turnTapePhysicalMsgId !== undefined));
      assert.equal(exactMessages.find((message) => message.role === "assistant")?.text, "visible answer");

      const timeline = await backend.getClientSession(sessionId, userId, { view: "timeline" });
      assert.ok(timeline);
      const timelineMessages = timeline.messages as MessageLike[];
      assert.equal(timelineMessages.filter((message) => message._runtimeEvent !== undefined).length, 0,
        "opaque runtime batches remain exact in the audit view but never become browser cards");
      const visibleAnswer = timelineMessages.find((message) => message.role === "assistant");
      assert.equal(visibleAnswer?.text, "visible answer");
      assert.equal(timelineMessages.some((message) => message._turnTapeProcess === true), false);
      const storage = await pool.query<{ record_storage_format: number }>(
        `SELECT record_storage_format FROM client_session_turn_tapes
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
        [sessionId, userId, tape.finalize.tapeId],
      );
      assert.equal(storage.rows[0]!.record_storage_format, 3);
    } finally {
      if (previousBatching === undefined) Reflect.deleteProperty(process.env, "LOSSLESS_TURN_TAPE_RUNTIME_BATCHING");
      else process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING = previousBatching;
    }
  });
});

describe("durable live turn frame journal", () => {
  maybe("commits exact gateway bytes idempotently, pages without a total cap, and switches to tape", async () => {
    const sessionId = "s-live-frame-journal";
    const userId = "c:901";
    const dispatchId = randomUUID();
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    await pool.query(
      `INSERT INTO turn_dispatches
         (dispatch_id,user_id,session_id,client_message_id,agent_id,request_hash,
          billing_request_id,status,owner_id,lease_until)
       VALUES ($1,901,$2,'cm-live','main',$3,$4,'accepted','test-owner',NOW()+INTERVAL '1 minute')`,
      [dispatchId, sessionId, "1".repeat(64), `billing-${dispatchId}`],
    );
    const payload1 = JSON.stringify({
      type: "outbound.message",
      sessionKey: "agent:main:webchat:dm:s-live-frame-journal",
      frameSeq: 1,
      peer: { id: sessionId, kind: "dm" },
      clientMessageId: "cm-live",
      blocks: [{ kind: "thinking", text: "step one" }],
    });
    const payload2 = JSON.stringify({
      type: "outbound.message",
      sessionKey: "agent:main:webchat:dm:s-live-frame-journal",
      frameSeq: 2,
      peer: { id: sessionId, kind: "dm" },
      clientMessageId: "cm-live",
      blocks: [{ kind: "text", text: "step two" }],
    });
    const base = {
      uid: 901n,
      sessionId,
      clientMessageId: "cm-live",
      agentContainerId: 444,
      sessionKey: "agent:main:webchat:dm:s-live-frame-journal",
    };
    await persistGatewayLiveFrame(pool, { ...base, frameSeq: 1, payload: payload1 });
    await persistGatewayLiveFrame(pool, { ...base, frameSeq: 1, payload: payload1 });
    await persistGatewayLiveFrame(pool, { ...base, frameSeq: 2, payload: payload2 });
    await assert.rejects(
      persistGatewayLiveFrame(pool, { ...base, frameSeq: 2, payload: `${payload2} ` }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /immutable payload conflict/);
        assert.equal(
          (error as { liveFramePermanentConflict?: unknown }).liveFramePermanentConflict,
          true,
        );
        return true;
      },
    );

    const first = await readClientSessionLiveFrames(pool, sessionId, userId, 0, 1);
    assert.ok(first);
    assert.equal(first.frames.length, 1);
    assert.equal(first.hasMore, true);
    assert.equal(first.hasTapeProjection, false);
    assert.equal(first.tapeProjectionVersion, 0);
    assert.deepEqual(first.streamClientMessageIds, ["cm-live"]);
    assert.deepEqual(first.frames[0]!.payload, JSON.parse(payload1));
    const second = await readClientSessionLiveFrames(
      pool,
      sessionId,
      userId,
      Number(first.nextCursor),
      1,
    );
    assert.ok(second);
    assert.equal(second.hasMore, false);
    assert.deepEqual(second.frames[0]!.payload, JSON.parse(payload2));
    assert.equal(await readClientSessionLiveFrames(pool, sessionId, "c:other", 0, 10), null);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await reconcileLiveStreamWithFinalTape(client, {
        dispatchId,
        status: "completed",
        tapeId: "a".repeat(64),
        tapeSha256: "b".repeat(64),
      });
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    const projected = await readClientSessionLiveFrames(pool, sessionId, userId, 0, 10);
    assert.ok(projected);
    assert.deepEqual(projected.frames, []);
    assert.deepEqual(projected.streamClientMessageIds, []);
    assert.equal(projected.hasTapeProjection, true);
    assert.equal(projected.tapeProjectionVersion, 1);
  });

  maybe("keeps one legacy stream durable when later messages change client identity", async () => {
    const sessionId = "s-live-frame-legacy-message-shift";
    const userId = "c:909";
    const sessionKey = `agent:main:webchat:dm:${sessionId}`;
    const agentContainerId = 450;
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const persist = async (frameSeq: number, clientMessageId: string | null): Promise<void> => {
      await persistGatewayLiveFrame(pool, {
        uid: 909n,
        sessionId,
        clientMessageId,
        agentContainerId,
        sessionKey,
        frameSeq,
        payload: JSON.stringify({
          type: "outbound.message",
          sessionKey,
          frameSeq,
          peer: { id: sessionId, kind: "dm" },
          ...(clientMessageId === null ? {} : { clientMessageId }),
          blocks: [{ kind: "text", text: `legacy frame ${frameSeq}` }],
        }),
      });
    };

    await persist(1, null);
    await persist(2, "ask-ans-legacy-shift");
    await persist(3, "m-legacy-shift-later");

    const streams = await pool.query<{
      stream_key: string;
      client_message_id: string | null;
      dispatch_id: string | null;
      attempt_no: number | null;
    }>(
      `SELECT stream_key,client_message_id,dispatch_id::text,attempt_no
         FROM client_session_live_streams
        WHERE session_id=$1 AND user_id=$2`,
      [sessionId, userId],
    );
    assert.deepEqual(streams.rows, [{
      stream_key: `legacy:${agentContainerId}:${sessionKey}`,
      client_message_id: "m-legacy-shift-later",
      dispatch_id: null,
      attempt_no: null,
    }]);
    const page = await readClientSessionLiveFrames(pool, sessionId, userId, 0, 10);
    assert.ok(page);
    assert.deepEqual(page.frames, [], "legacy streams never enter the hot live-frames path");
    assert.deepEqual(page.streamClientMessageIds, []);
    assert.equal(page.hasMoreBefore, false);
  });

  maybe("legacy relaxation preserves every strict stream identity guard independently", async () => {
    // session_id remains strict on a legacy-key collision.
    const sessionKey = "agent:main:webchat:dm:s-live-guard-shared";
    await backend.upsertClientSession(mkSession({ id: "s-live-guard-session-a", userId: "c:930" }));
    await backend.upsertClientSession(mkSession({ id: "s-live-guard-session-b", userId: "c:930" }));
    const legacyBase = {
      uid: 930n,
      sessionId: "s-live-guard-session-a",
      clientMessageId: null,
      agentContainerId: 530,
      sessionKey,
      frameSeq: 1,
      payload: JSON.stringify({ type: "outbound.message", sessionKey, frameSeq: 1 }),
    };
    await persistGatewayLiveFrame(pool, legacyBase);
    await assert.rejects(
      persistGatewayLiveFrame(pool, {
        ...legacyBase,
        sessionId: "s-live-guard-session-b",
        frameSeq: 2,
        payload: JSON.stringify({ type: "outbound.message", sessionKey, frameSeq: 2 }),
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /live frame stream identity conflict/);
        assert.equal(
          (error as { liveFramePermanentConflict?: unknown }).liveFramePermanentConflict,
          true,
        );
        return true;
      },
      "session_id drift must remain rejected",
    );

    // user_id remains strict even though the session FK itself is shared.
    const userSessionId = "s-live-guard-user";
    const userSessionKey = `agent:main:webchat:dm:${userSessionId}`;
    await backend.upsertClientSession(mkSession({ id: userSessionId, userId: "c:931" }));
    const userBase = {
      uid: 931n,
      sessionId: userSessionId,
      clientMessageId: null,
      agentContainerId: 531,
      sessionKey: userSessionKey,
      frameSeq: 1,
      payload: JSON.stringify({ type: "outbound.message", sessionKey: userSessionKey, frameSeq: 1 }),
    };
    await persistGatewayLiveFrame(pool, userBase);
    await assert.rejects(
      persistGatewayLiveFrame(pool, {
        ...userBase,
        uid: 932n,
        frameSeq: 2,
        payload: JSON.stringify({ type: "outbound.message", sessionKey: userSessionKey, frameSeq: 2 }),
      }),
      /live frame stream identity conflict/,
      "user_id drift must remain rejected",
    );

    // source remains strict on an otherwise identical legacy row.
    const sourceSessionId = "s-live-guard-source";
    const sourceUserId = "c:933";
    const sourceSessionKey = `agent:main:webchat:dm:${sourceSessionId}`;
    const sourceContainerId = 532;
    await backend.upsertClientSession(mkSession({ id: sourceSessionId, userId: sourceUserId }));
    await pool.query(
      `INSERT INTO client_session_live_streams
         (stream_key,session_id,user_id,client_message_id,dispatch_id,attempt_no,
          agent_container_id,source,projection_source,import_sha256)
       VALUES ($1,$2,$3,NULL,NULL,NULL,$4,'rollout_import','live',$5)`,
      [
        `legacy:${sourceContainerId}:${sourceSessionKey}`,
        sourceSessionId,
        sourceUserId,
        sourceContainerId,
        "9".repeat(64),
      ],
    );
    await assert.rejects(
      persistGatewayLiveFrame(pool, {
        uid: 933n,
        sessionId: sourceSessionId,
        clientMessageId: null,
        agentContainerId: sourceContainerId,
        sessionKey: sourceSessionKey,
        frameSeq: 1,
        payload: JSON.stringify({ type: "outbound.message", sessionKey: sourceSessionKey, frameSeq: 1 }),
      }),
      /live frame stream identity conflict/,
      "source drift must remain rejected",
    );

    // Dispatch-backed streams keep exact client-message, dispatch, attempt and
    // container identity. Seed one independently mismatched dimension per row.
    const dispatchCases: Array<{
      label: string;
      uid: number;
      storedClientMessageId?: string;
      storedDispatchId?: string;
      storedAttemptNo?: number;
      storedContainerId?: number;
    }> = [
      { label: "client_message_id", uid: 934, storedClientMessageId: "cm-other" },
      { label: "dispatch_id", uid: 935, storedDispatchId: randomUUID() },
      { label: "attempt_no", uid: 936, storedAttemptNo: 2 },
      { label: "agent_container_id", uid: 937, storedContainerId: 999 },
    ];
    for (const identityCase of dispatchCases) {
      const dispatchId = randomUUID();
      const caseSessionId = `s-live-guard-dispatch-${identityCase.label}`;
      const caseUserId = `c:${identityCase.uid}`;
      const clientMessageId = `cm-${identityCase.label}`;
      const caseSessionKey = `agent:main:webchat:dm:${caseSessionId}`;
      const agentContainerId = 600 + identityCase.uid;
      await backend.upsertClientSession(mkSession({ id: caseSessionId, userId: caseUserId }));
      await pool.query(
        `INSERT INTO turn_dispatches
           (dispatch_id,user_id,session_id,client_message_id,agent_id,request_hash,
            billing_request_id,status,owner_id,lease_until)
         VALUES ($1,$2,$3,$4,'main',$5,$6,'accepted','test-owner',NOW()+INTERVAL '1 minute')`,
        [
          dispatchId,
          identityCase.uid,
          caseSessionId,
          clientMessageId,
          "d".repeat(64),
          `billing-${dispatchId}`,
        ],
      );
      await pool.query(
        `INSERT INTO client_session_live_streams
           (stream_key,session_id,user_id,client_message_id,dispatch_id,attempt_no,
            agent_container_id,source,projection_source)
         VALUES ($1,$2,$3,$4,$5::uuid,$6,$7,'gateway','live')`,
        [
          `dispatch:${dispatchId}:1`,
          caseSessionId,
          caseUserId,
          identityCase.storedClientMessageId ?? clientMessageId,
          identityCase.storedDispatchId ?? dispatchId,
          identityCase.storedAttemptNo ?? 1,
          identityCase.storedContainerId ?? agentContainerId,
        ],
      );
      await assert.rejects(
        persistGatewayLiveFrame(pool, {
          uid: BigInt(identityCase.uid),
          sessionId: caseSessionId,
          clientMessageId,
          agentContainerId,
          sessionKey: caseSessionKey,
          frameSeq: 1,
          payload: JSON.stringify({ type: "outbound.message", sessionKey: caseSessionKey, frameSeq: 1 }),
        }),
        /live frame stream identity conflict/,
        `${identityCase.label} drift must remain rejected`,
      );
    }
  });

  maybe("interrupted tape finalize also projects an existing live stream to tape", async () => {
    const sessionId = "s-live-frame-interrupted-projection";
    const userId = "c:904";
    const sessionKey = `agent:main:webchat:dm:${sessionId}`;
    const clientMessageId = "cm-interrupted";
    const dispatchId = randomUUID();
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    await pool.query(
      `INSERT INTO turn_dispatches
         (dispatch_id,user_id,session_id,client_message_id,agent_id,request_hash,
          billing_request_id,status,outcome,owner_id,lease_until)
       VALUES ($1,904,$2,$3,'main',$4,$5,'terminal','interrupted','test-owner',NOW()+INTERVAL '1 minute')`,
      [dispatchId, sessionId, clientMessageId, "5".repeat(64), `billing-${dispatchId}`],
    );
    await persistGatewayLiveFrame(pool, {
      uid: 904n,
      sessionId,
      clientMessageId,
      agentContainerId: 446,
      sessionKey,
      frameSeq: 1,
      payload: JSON.stringify({
        type: "outbound.message",
        sessionKey,
        frameSeq: 1,
        peer: { id: sessionId, kind: "dm" },
        clientMessageId,
        blocks: [{ kind: "text", text: "partial work" }],
      }),
    });
    const live = await readClientSessionLiveFrames(pool, sessionId, userId, 0, 10);
    assert.ok(live);
    assert.equal(live.frames.length, 0, "terminal dispatch is not on the hot path");
    assert.deepEqual(live.streamClientMessageIds, []);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await reconcileLiveStreamWithFinalTape(client, {
        dispatchId,
        status: "interrupted",
        tapeId: "e".repeat(64),
        tapeSha256: "f".repeat(64),
      });
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    const projected = await readClientSessionLiveFrames(pool, sessionId, userId, 0, 10);
    assert.ok(projected);
    assert.deepEqual(projected.frames, []);
    assert.deepEqual(projected.streamClientMessageIds, []);
    assert.equal(projected.hasTapeProjection, true);
    assert.equal(projected.tapeProjectionVersion, 1);
  });

  maybe("first frame after an already-finalized abnormal tape mints a tape stream, not a live orphan", async () => {
    // Crash-before-first-frame: the tape finalizes while no live stream row
    // exists yet; the terminal frame that arrives afterwards must not create a
    // permanent projection_source='live' row the startup convergence can never
    // match (it would have no tape_id).
    const sessionId = "s-live-frame-late-first-frame";
    const userId = "c:905";
    const sessionKey = `agent:main:webchat:dm:${sessionId}`;
    const clientMessageId = "cm-late-first";
    const dispatchId = randomUUID();
    const tapeId = "9".repeat(64);
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    await pool.query(
      `INSERT INTO turn_dispatches
         (dispatch_id,user_id,session_id,client_message_id,agent_id,request_hash,
          billing_request_id,status,outcome,owner_id,lease_until)
       VALUES ($1,905,$2,$3,'main',$4,$5,'terminal','interrupted','test-owner',NOW()+INTERVAL '1 minute')`,
      [dispatchId, sessionId, clientMessageId, "6".repeat(64), `billing-${dispatchId}`],
    );
    await pool.query(
      `INSERT INTO client_session_turn_tapes
         (session_id,user_id,tape_id,agent_id,turn_index,status,turn_key,tape_sha256,
          total_bytes,part_count,created_at,finalized_at,dispatch_id,attempt_no,client_message_id)
       VALUES ($1,$2,$3,'main',1,'interrupted',$4,$5,10,1,1,1,$6::uuid,1,$7)`,
      [sessionId, userId, tapeId, "7".repeat(64), "8".repeat(64), dispatchId, clientMessageId],
    );
    await persistGatewayLiveFrame(pool, {
      uid: 905n,
      sessionId,
      clientMessageId,
      agentContainerId: 447,
      sessionKey,
      frameSeq: 1,
      payload: JSON.stringify({
        type: "outbound.message",
        sessionKey,
        frameSeq: 1,
        peer: { id: sessionId, kind: "dm" },
        clientMessageId,
        blocks: [{ kind: "text", text: "terminal error frame" }],
      }),
    });
    const streamRow = (
      await pool.query<{
        projection_source: string;
        terminal_status: string | null;
        tape_id: string | null;
        tape_sha256: string | null;
      }>(
        `SELECT projection_source,terminal_status,tape_id,tape_sha256
           FROM client_session_live_streams
          WHERE session_id=$1 AND user_id=$2`,
        [sessionId, userId],
      )
    ).rows[0];
    assert.ok(streamRow);
    assert.equal(streamRow.projection_source, "tape");
    assert.equal(streamRow.terminal_status, "interrupted");
    assert.equal(streamRow.tape_id, tapeId);
    assert.equal(streamRow.tape_sha256, "8".repeat(64));

    const page = await readClientSessionLiveFrames(pool, sessionId, userId, 0, 10);
    assert.ok(page);
    assert.deepEqual(page.frames, []);
    assert.deepEqual(page.streamClientMessageIds, []);
    assert.equal(page.hasTapeProjection, true);
    assert.equal(page.tapeProjectionVersion, 1);
  });

  maybe("persist and finalize serialize on the dispatch row (late-first-frame race)", async () => {
    // Real interleaving through production code: a frame-writer holds the
    // dispatch row (persist's first statement), a finalize transaction (tape
    // insert + the same dispatch lock + reconcile) must block on that lock —
    // proven via pg_locks, not a timer — and once it commits, the production
    // persistGatewayLiveFrame must mint an already-projected tape stream.
    const sessionId = "s-live-frame-race-barrier";
    const userId = "c:907";
    const sessionKey = `agent:main:webchat:dm:${sessionId}`;
    const clientMessageId = "cm-race";
    const dispatchId = randomUUID();
    const tapeId = "1".repeat(64);
    const tapeSha256 = "2".repeat(64);
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    await pool.query(
      `INSERT INTO turn_dispatches
         (dispatch_id,user_id,session_id,client_message_id,agent_id,request_hash,
          billing_request_id,status,outcome,owner_id,lease_until)
       VALUES ($1,907,$2,$3,'main',$4,$5,'terminal','interrupted','test-owner',NOW()+INTERVAL '1 minute')`,
      [dispatchId, sessionId, clientMessageId, "8".repeat(64), `billing-${dispatchId}`],
    );

    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      // Same first statement as persistGatewayLiveFrame's writer path.
      await holder.query(
        `SELECT dispatch_id::text FROM turn_dispatches
          WHERE user_id=$1 AND session_id=$2 AND client_message_id=$3 FOR UPDATE`,
        ["907", sessionId, clientMessageId],
      );

      let finalizeSettled = false;
      const finalize = (async () => {
        const c2 = await pool.connect();
        try {
          await c2.query("BEGIN");
          await c2.query(
            `INSERT INTO client_session_turn_tapes
               (session_id,user_id,tape_id,agent_id,turn_index,status,turn_key,tape_sha256,
                total_bytes,part_count,created_at,finalized_at,dispatch_id,attempt_no,client_message_id)
             VALUES ($1,$2,$3,'main',1,'interrupted',$4,$5,10,1,1,1,$6::uuid,1,$7)`,
            [sessionId, userId, tapeId, "3".repeat(64), tapeSha256, dispatchId, clientMessageId],
          );
          // Same lock protocol as convergeDispatchOnFinalize.
          await c2.query(`SELECT 1 FROM turn_dispatches WHERE dispatch_id=$1::uuid FOR UPDATE`, [
            dispatchId,
          ]);
          await reconcileLiveStreamWithFinalTape(c2, {
            dispatchId,
            status: "interrupted",
            tapeId,
            tapeSha256,
          });
          await c2.query("COMMIT");
        } catch (err) {
          try { await c2.query("ROLLBACK"); } catch { /* connection-level failure */ }
          throw err;
        } finally {
          c2.release();
        }
      })().then(() => {
        finalizeSettled = true;
      });

      let blockedLocks = 0;
      for (let probe = 0; probe < 20 && blockedLocks === 0; probe += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        blockedLocks = Number(
          (
            await pool.query<{ count: string }>(
              "SELECT COUNT(*)::text AS count FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND pid <> pg_backend_pid()",
            )
          ).rows[0]?.count ?? "0",
        );
      }
      assert.ok(blockedLocks > 0, "finalize should be blocked on the dispatch row lock");
      assert.equal(finalizeSettled, false);

      await holder.query("ROLLBACK");
      await finalize;

      // Production writer runs AFTER the finalize committed: its tape probe
      // statement must observe the committed tape through its fresh snapshot.
      await persistGatewayLiveFrame(pool, {
        uid: 907n,
        sessionId,
        clientMessageId,
        agentContainerId: 448,
        sessionKey,
        frameSeq: 1,
        payload: JSON.stringify({
          type: "outbound.message",
          sessionKey,
          frameSeq: 1,
          peer: { id: sessionId, kind: "dm" },
          clientMessageId,
          blocks: [{ kind: "text", text: "post-finalize frame" }],
        }),
      });
      const streamRow = (
        await pool.query<{
          projection_source: string;
          terminal_status: string | null;
          tape_id: string | null;
          tape_sha256: string | null;
        }>(
          `SELECT projection_source,terminal_status,tape_id,tape_sha256
             FROM client_session_live_streams
            WHERE session_id=$1 AND user_id=$2`,
          [sessionId, userId],
        )
      ).rows[0];
      assert.ok(streamRow);
      assert.equal(streamRow.projection_source, "tape");
      assert.equal(streamRow.terminal_status, "interrupted");
      assert.equal(streamRow.tape_id, tapeId);
      assert.equal(streamRow.tape_sha256, tapeSha256);
    } finally {
      holder.release();
    }
  });

  maybe("a frame writer waiting behind a finalize commit still mints a tape stream", async () => {
    // The critical interleaving from the review: finalize holds the dispatch
    // row, the PRODUCTION persistGatewayLiveFrame starts and blocks on its
    // FOR UPDATE, finalize commits (tape now durable), then the writer acquires
    // the lock and its tape-probe statement — a fresh READ COMMITTED snapshot
    // — must observe the tape. A regression back to a single locked statement
    // would keep the pre-wait snapshot, mint a live orphan, and fail here.
    const sessionId = "s-live-frame-race-finalize-first";
    const userId = "c:908";
    const sessionKey = `agent:main:webchat:dm:${sessionId}`;
    const clientMessageId = "cm-race-fin";
    const dispatchId = randomUUID();
    const tapeId = "4".repeat(64);
    const tapeSha256 = "5".repeat(64);
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    await pool.query(
      `INSERT INTO turn_dispatches
         (dispatch_id,user_id,session_id,client_message_id,agent_id,request_hash,
          billing_request_id,status,outcome,owner_id,lease_until)
       VALUES ($1,908,$2,$3,'main',$4,$5,'terminal','interrupted','test-owner',NOW()+INTERVAL '1 minute')`,
      [dispatchId, sessionId, clientMessageId, "9".repeat(64), `billing-${dispatchId}`],
    );

    const finalizer = await pool.connect();
    let persistSettled = false;
    try {
      await finalizer.query("BEGIN");
      await finalizer.query(
        `INSERT INTO client_session_turn_tapes
           (session_id,user_id,tape_id,agent_id,turn_index,status,turn_key,tape_sha256,
            total_bytes,part_count,created_at,finalized_at,dispatch_id,attempt_no,client_message_id)
         VALUES ($1,$2,$3,'main',1,'interrupted',$4,$5,10,1,1,1,$6::uuid,1,$7)`,
        [sessionId, userId, tapeId, "6".repeat(64), tapeSha256, dispatchId, clientMessageId],
      );
      await finalizer.query(`SELECT 1 FROM turn_dispatches WHERE dispatch_id=$1::uuid FOR UPDATE`, [
        dispatchId,
      ]);

      const persist = persistGatewayLiveFrame(pool, {
        uid: 908n,
        sessionId,
        clientMessageId,
        agentContainerId: 449,
        sessionKey,
        frameSeq: 1,
        payload: JSON.stringify({
          type: "outbound.message",
          sessionKey,
          frameSeq: 1,
          peer: { id: sessionId, kind: "dm" },
          clientMessageId,
          blocks: [{ kind: "text", text: "frame during finalize" }],
        }),
      }).then(() => {
        persistSettled = true;
      });

      let blockedLocks = 0;
      for (let probe = 0; probe < 20 && blockedLocks === 0; probe += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        blockedLocks = Number(
          (
            await pool.query<{ count: string }>(
              "SELECT COUNT(*)::text AS count FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND pid <> pg_backend_pid()",
            )
          ).rows[0]?.count ?? "0",
        );
      }
      assert.ok(blockedLocks > 0, "production persist should be blocked on the dispatch row lock");
      assert.equal(persistSettled, false);

      await reconcileLiveStreamWithFinalTape(finalizer, {
        dispatchId,
        status: "interrupted",
        tapeId,
        tapeSha256,
      });
      await finalizer.query("COMMIT");
      await persist;
      assert.equal(persistSettled, true);

      const streamRow = (
        await pool.query<{
          projection_source: string;
          terminal_status: string | null;
          tape_id: string | null;
          tape_sha256: string | null;
        }>(
          `SELECT projection_source,terminal_status,tape_id,tape_sha256
             FROM client_session_live_streams
            WHERE session_id=$1 AND user_id=$2`,
          [sessionId, userId],
        )
      ).rows[0];
      assert.ok(streamRow);
      assert.equal(streamRow.projection_source, "tape");
      assert.equal(streamRow.terminal_status, "interrupted");
      assert.equal(streamRow.tape_id, tapeId);
      assert.equal(streamRow.tape_sha256, tapeSha256);
    } finally {
      finalizer.release();
    }
  });

  maybe("convergeFinalizedTapeLiveStreams sweeps only finalized abnormal streams, idempotently", async () => {
    const sessionId = "s-live-frame-converge";
    const userId = "c:906";
    const lateTapeDispatchId = randomUUID();
    const lateTapeId = "d".repeat(64);
    const backfilledDispatchId = randomUUID();
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    await pool.query(
      `INSERT INTO turn_dispatches
         (dispatch_id,user_id,session_id,client_message_id,agent_id,request_hash,
          billing_request_id,status,outcome,owner_id,lease_until)
       VALUES ($1,906,$2,'cm-converge-late','main',$3,$4,'terminal','interrupted','test-owner',NOW()+INTERVAL '1 minute'),
              ($5,906,$2,'cm-converge-a','main',$6,$7,'terminal','interrupted','test-owner',NOW()+INTERVAL '1 minute')`,
      [
        lateTapeDispatchId,
        sessionId,
        "e".repeat(64),
        `billing-${lateTapeDispatchId}`,
        backfilledDispatchId,
        "1".repeat(64),
        `billing-${backfilledDispatchId}`,
      ],
    );
    await pool.query(
      `INSERT INTO client_session_turn_tapes
         (session_id,user_id,tape_id,agent_id,turn_index,status,turn_key,tape_sha256,
          total_bytes,part_count,created_at,finalized_at,dispatch_id,attempt_no,client_message_id)
       VALUES ($1,$2,$3,'main',1,'interrupted',$4,$5,10,1,1,1,$6::uuid,1,'cm-converge-late'),
              ($1,$2,$7,'main',2,'interrupted',$8,$9,10,1,1,1,$10::uuid,1,'cm-converge-a')`,
      [
        sessionId,
        userId,
        lateTapeId,
        "f".repeat(64),
        "0".repeat(64),
        lateTapeDispatchId,
        "a".repeat(64),
        "2".repeat(64),
        "3".repeat(64),
        backfilledDispatchId,
      ],
    );
    // conv-a: pre-fix shape — reconcile backfilled terminal_status+tape_id but
    // the old CASE kept projection_source='live' (needs dispatch linkage).
    // conv-e: tape_id-less orphan whose dispatch got its tape finalized later —
    // the exact backlog shape the startup convergence must also repair.
    await pool.query(
      `INSERT INTO client_session_live_streams
         (stream_key,session_id,user_id,source,projection_source,terminal_status,tape_id,
          dispatch_id,attempt_no,import_sha256)
       VALUES
         ('conv-a',$1,$2,'gateway','live','interrupted',$3,$4::uuid,1,NULL),
         ('conv-b',$1,$2,'gateway','live',NULL,NULL,NULL,NULL,NULL),
         ('conv-c',$1,$2,'gateway','live','interrupted',NULL,NULL,NULL,NULL),
         ('conv-d',$1,$2,'rollout_import','live','crashed',$5,NULL,NULL,$6),
         ('conv-e',$1,$2,'gateway','live',NULL,NULL,$7::uuid,1,NULL)`,
      [
        sessionId,
        userId,
        "a".repeat(64),
        backfilledDispatchId,
        "b".repeat(64),
        "c".repeat(64),
        lateTapeDispatchId,
      ],
    );
    const first = await convergeFinalizedTapeLiveStreams(pool);
    assert.equal(first.converged, 2);
    const states = new Map(
      (
        await pool.query<{
          stream_key: string;
          projection_source: string;
          terminal_status: string | null;
          tape_id: string | null;
          tape_sha256: string | null;
        }>(
          `SELECT stream_key,projection_source,terminal_status,tape_id,tape_sha256
             FROM client_session_live_streams
            WHERE session_id=$1 AND user_id=$2`,
          [sessionId, userId],
        )
      ).rows.map((row) => [row.stream_key, row]),
    );
    assert.equal(states.get("conv-a")?.projection_source, "tape");
    assert.equal(states.get("conv-b")?.projection_source, "live");
    assert.equal(states.get("conv-c")?.projection_source, "live");
    assert.equal(states.get("conv-d")?.projection_source, "live");
    assert.equal(states.get("conv-e")?.projection_source, "tape");
    assert.equal(states.get("conv-e")?.terminal_status, "interrupted");
    assert.equal(states.get("conv-e")?.tape_id, lateTapeId);
    assert.equal(states.get("conv-e")?.tape_sha256, "0".repeat(64));
    const second = await convergeFinalizedTapeLiveStreams(pool);
    assert.equal(second.converged, 0);
  });

  maybe("hides leftover live journals whose client_message_id already has a completed tape", async () => {
    const sessionId = "s-live-frame-completed-cmid-hide";
    const userId = "c:926";
    const sessionKey = "agent:main:webchat:dm:s-live-frame-completed-cmid-hide";
    const tapeId = "e".repeat(64);
    const leftoverCmid = "ask-ans-completed-cmid";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    await pool.query(
      `INSERT INTO client_session_turn_tapes
         (session_id,user_id,tape_id,agent_id,turn_index,status,turn_key,tape_sha256,
          total_bytes,part_count,created_at,finalized_at,client_message_id)
       VALUES ($1,$2,$3,'main',1,'completed',$4,$5,10,1,1,1,$6)`,
      [sessionId, userId, tapeId, "f".repeat(64), "0".repeat(64), leftoverCmid],
    );
    await pool.query(
      `INSERT INTO client_session_live_streams
         (stream_key,session_id,user_id,client_message_id,source,projection_source,terminal_status)
       VALUES ($1,$2,$3,$4,'gateway','live','interrupted')`,
      [`legacy:26:${sessionKey}`, sessionId, userId, leftoverCmid],
    );
    await pool.query(
      `INSERT INTO client_session_live_frames
         (stream_key,source,agent_container_id,session_key,frame_seq,payload,payload_sha256)
       VALUES ($1,'gateway',26,$2,811,$3,$4)`,
      [
        `legacy:26:${sessionKey}`,
        sessionKey,
        Buffer.from(JSON.stringify({
          type: "outbound.error",
          code: "upstream_failed",
          clientMessageId: leftoverCmid,
        })),
        "a".repeat(64),
      ],
    );
    const before = await readClientSessionLiveFrames(pool, sessionId, userId, 0, 10);
    assert.ok(before);
    assert.equal(before.frames.length, 0);
    assert.deepEqual(before.streamClientMessageIds, []);
    const first = await convergeFinalizedTapeLiveStreams(pool);
    assert.equal(first.converged, 1);
    const state = await pool.query(
      `SELECT projection_source,tape_id FROM client_session_live_streams
        WHERE session_id=$1 AND user_id=$2`,
      [sessionId, userId],
    );
    assert.equal(state.rows[0]?.projection_source, "tape");
    assert.equal(state.rows[0]?.tape_id, tapeId);
    const second = await convergeFinalizedTapeLiveStreams(pool);
    assert.equal(second.converged, 0);
  });

  maybe("keeps later dispatches and server-authored frames durable after a frame sequence restart", async () => {
    const sessionId = "s-live-frame-sequence-reset";
    const userId = "c:903";
    const sessionKey = "agent:main:webchat:dm:s-live-frame-sequence-reset";
    const firstDispatchId = randomUUID();
    const secondDispatchId = randomUUID();
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    await pool.query(
      `INSERT INTO turn_dispatches
         (dispatch_id,user_id,session_id,client_message_id,agent_id,request_hash,
          billing_request_id,status,owner_id,lease_until)
       VALUES
         ($1,903,$3,'cm-reset-first','main',$4,$5,'accepted','test-owner',NOW()+INTERVAL '1 minute'),
         ($2,903,$3,'cm-reset-second','main',$6,$7,'accepted','test-owner',NOW()+INTERVAL '1 minute')`,
      [
        firstDispatchId,
        secondDispatchId,
        sessionId,
        "3".repeat(64),
        `billing-${firstDispatchId}`,
        "4".repeat(64),
        `billing-${secondDispatchId}`,
      ],
    );
    const firstPayload = JSON.stringify({
      type: "outbound.message",
      sessionKey,
      frameSeq: 1,
      peer: { id: sessionId, kind: "dm" },
      clientMessageId: "cm-reset-first",
      blocks: [{ kind: "text", text: "first generation" }],
    });
    const secondPayload = JSON.stringify({
      type: "outbound.message",
      sessionKey,
      frameSeq: 1,
      peer: { id: sessionId, kind: "dm" },
      clientMessageId: "cm-reset-second",
      blocks: [{ kind: "text", text: "second generation" }],
    });
    const serverAuthoredPayload = JSON.stringify({
      type: "outbound.message",
      sessionKey,
      frameSeq: 1,
      peer: { id: sessionId, kind: "dm" },
      blocks: [{ kind: "text", text: "scheduled result" }],
      cronJob: { id: "remind-live-frame-reset", heartbeat: false },
    });
    const base = {
      uid: 903n,
      sessionId,
      agentContainerId: 445,
      sessionKey,
      frameSeq: 1,
    };

    await persistGatewayLiveFrame(pool, {
      ...base,
      clientMessageId: "cm-reset-first",
      payload: firstPayload,
    });
    await Promise.all([
      persistGatewayLiveFrame(pool, {
        ...base,
        clientMessageId: "cm-reset-second",
        payload: secondPayload,
      }),
      persistGatewayLiveFrame(pool, {
        ...base,
        clientMessageId: "cm-reset-second",
        payload: secondPayload,
      }),
    ]);
    await Promise.all([
      persistGatewayLiveFrame(pool, {
        ...base,
        clientMessageId: null,
        payload: serverAuthoredPayload,
      }),
      persistGatewayLiveFrame(pool, {
        ...base,
        clientMessageId: null,
        payload: serverAuthoredPayload,
      }),
    ]);
    await assert.rejects(
      persistGatewayLiveFrame(pool, {
        ...base,
        clientMessageId: "cm-reset-second",
        payload: `${secondPayload} `,
      }),
      /immutable payload conflict/,
    );

    const stored = await pool.query<{ frame_count: string; session_key_count: string }>(
      `SELECT COUNT(*)::text AS frame_count,COUNT(DISTINCT session_key)::text AS session_key_count
         FROM client_session_live_frames
        WHERE agent_container_id=$1 AND frame_seq=1`,
      [base.agentContainerId],
    );
    assert.deepEqual(stored.rows[0], { frame_count: "3", session_key_count: "3" });
    const page = await readClientSessionLiveFrames(pool, sessionId, userId, 0, 10);
    assert.ok(page);
    assert.deepEqual(
      page.frames.map((frame) => frame.payload),
      [JSON.parse(firstPayload), JSON.parse(secondPayload)],
    );
    assert.deepEqual(page.streamClientMessageIds, ["cm-reset-first", "cm-reset-second"]);
  });

  maybe("imports one proven crashed rollout atomically and rejects identity or payload drift", async () => {
    const sessionId = "s-live-rollout-import";
    const userId = "c:902";
    const dispatchId = randomUUID();
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    await pool.query(
      `INSERT INTO turn_dispatches
         (dispatch_id,user_id,session_id,client_message_id,agent_id,request_hash,
          billing_request_id,status,outcome,terminal_at)
       VALUES ($1,902,$2,'cm-import','main',$3,$4,'terminal','crashed',NOW())`,
      [dispatchId, sessionId, "2".repeat(64), `billing-${dispatchId}`],
    );
    const payloads = [
      JSON.stringify({ type: "outbound.message", peer: { id: sessionId, kind: "dm" }, blocks: [{ kind: "thinking", text: "kept" }] }),
      JSON.stringify({ type: "outbound.message", peer: { id: sessionId, kind: "dm" }, blocks: [{ kind: "tool_result", toolName: "exec", isError: false, output: "exact" }] }),
    ];
    const input = {
      uid: 902n,
      sessionId,
      clientMessageId: "cm-import",
      dispatchId,
      attemptNo: 1,
      rolloutSha256: "c".repeat(64),
      provenance: { threadId: "thread-exact", bytes: 42 },
      payloads,
    };
    assert.deepEqual(await importRolloutLiveFrames(pool, input), { inserted: 2, idempotent: 0 });
    assert.deepEqual(await importRolloutLiveFrames(pool, input), { inserted: 0, idempotent: 2 });
    await assert.rejects(
      importRolloutLiveFrames(pool, { ...input, payloads: [payloads[0]!, `${payloads[1]} `] }),
      /immutable payload conflict/,
    );
    await assert.rejects(
      importRolloutLiveFrames(pool, { ...input, dispatchId: randomUUID() }),
      /authoritative crash/,
    );
    const page = await readClientSessionLiveFrames(pool, sessionId, userId, 0, 10);
    assert.ok(page);
    assert.equal(page.frames.length, 0, "terminal rollout import is not on the hot live-frames path");
    assert.deepEqual(page.streamClientMessageIds, []);

    await pool.query("DELETE FROM client_sessions WHERE id=$1 AND user_id=$2", [sessionId, userId]);
    const rows = await pool.query("SELECT 1 FROM client_session_live_frames");
    assert.equal(rows.rowCount, 0, "session deletion owns journal retention via cascade");
  });

  maybe("pruneProjectedLiveFrames deletes recorded tape frames, keeps tapeless tape and live", async () => {
    const userId = "c:911";
    const recorded = {
      sessionId: "s-prune-recorded-tape",
      dispatchId: randomUUID(),
      tapeId: "a1".repeat(32),
      tapeSha: "b1".repeat(32),
      clientMessageId: "cm-prune-recorded",
    };
    const tapeless = {
      sessionId: "s-prune-tapeless-tape",
      dispatchId: randomUUID(),
      tapeId: "a2".repeat(32),
      tapeSha: "b2".repeat(32),
      clientMessageId: "cm-prune-tapeless",
    };
    const live = {
      sessionId: "s-prune-keep-live",
      dispatchId: randomUUID(),
      clientMessageId: "cm-prune-live",
    };
    for (const spec of [recorded, tapeless, live]) {
      await backend.upsertClientSession(mkSession({ id: spec.sessionId, userId }));
      await pool.query(
        `INSERT INTO turn_dispatches
           (dispatch_id,user_id,session_id,client_message_id,agent_id,request_hash,
            billing_request_id,status,owner_id,lease_until)
         VALUES ($1,911,$2,$3,'main',$4,$5,'accepted','test-owner',NOW()+INTERVAL '1 minute')`,
        [spec.dispatchId, spec.sessionId, spec.clientMessageId, "9".repeat(64), `billing-${spec.dispatchId}`],
      );
      await persistGatewayLiveFrame(pool, {
        uid: 911n,
        sessionId: spec.sessionId,
        clientMessageId: spec.clientMessageId,
        agentContainerId: 460,
        sessionKey: `agent:main:webchat:dm:${spec.sessionId}`,
        frameSeq: 1,
        payload: JSON.stringify({
          type: "outbound.message",
          sessionKey: `agent:main:webchat:dm:${spec.sessionId}`,
          frameSeq: 1,
          peer: { id: spec.sessionId, kind: "dm" },
          clientMessageId: spec.clientMessageId,
          blocks: [{ kind: "text", text: spec.sessionId }],
        }),
      });
    }
    const project = async (dispatchId: string, tapeId: string, tapeSha: string) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await reconcileLiveStreamWithFinalTape(client, {
          dispatchId,
          status: "completed",
          tapeId,
          tapeSha256: tapeSha,
        });
        await client.query("COMMIT");
      } finally {
        client.release();
      }
    };
    await project(recorded.dispatchId, recorded.tapeId, recorded.tapeSha);
    await project(tapeless.dispatchId, tapeless.tapeId, tapeless.tapeSha);
    const payload = Buffer.from(JSON.stringify({ id: "rec-1", role: "assistant", text: "kept" }));
    await pool.query(
      `INSERT INTO client_session_turn_tapes
         (session_id,user_id,tape_id,agent_id,turn_index,status,turn_key,tape_sha256,
          total_bytes,part_count,billing_anchor_id,created_at,finalized_at)
       VALUES ($1,$2,$3,'main',1,'completed',$4,$5,$6,1,'rec-1',$7,$7)`,
      [
        recorded.sessionId,
        userId,
        recorded.tapeId,
        "c1".repeat(32),
        recorded.tapeSha,
        payload.length,
        Date.now(),
      ],
    );
    await pool.query(
      `INSERT INTO client_session_turn_tape_records
         (session_id,user_id,tape_id,msg_id,ordinal,role,ts,content_sha256,payload)
       VALUES ($1,$2,$3,'rec-1',0,'assistant',$4,$5,$6)`,
      [recorded.sessionId, userId, recorded.tapeId, Date.now(), sha256(payload), payload],
    );

    const first = await pruneProjectedLiveFrames(pool, { batchSize: 10 });
    assert.equal(first.deletedFrames, 1);
    assert.equal(first.prunedStreams, 1);
    const second = await pruneProjectedLiveFrames(pool, { batchSize: 10 });
    assert.deepEqual(second, { deletedFrames: 0, prunedStreams: 0 });

    const remaining = await pool.query<{ session_id: string; n: string }>(
      `SELECT s.session_id,COUNT(*)::text AS n
         FROM client_session_live_frames f
         JOIN client_session_live_streams s ON s.stream_key=f.stream_key
        WHERE s.session_id=ANY($1::text[])
        GROUP BY s.session_id
        ORDER BY s.session_id`,
      [[recorded.sessionId, tapeless.sessionId, live.sessionId]],
    );
    assert.deepEqual(remaining.rows, [
      { session_id: live.sessionId, n: "1" },
      { session_id: tapeless.sessionId, n: "1" },
    ]);
  });

  maybe("retireDeadLiveStreams retires dead live keys and never touches accepted or rollout", async () => {
    const userId = "c:912";
    const dead = {
      sessionId: "s-retire-dead-terminal",
      dispatchId: randomUUID(),
      clientMessageId: "cm-retire-dead",
    };
    const accepted = {
      sessionId: "s-retire-accepted-inflight",
      dispatchId: randomUUID(),
      clientMessageId: "cm-retire-accepted",
    };
    const freshLegacySessionId = "s-retire-fresh-legacy";
    await backend.upsertClientSession(mkSession({ id: dead.sessionId, userId }));
    await backend.upsertClientSession(mkSession({ id: accepted.sessionId, userId }));
    await backend.upsertClientSession(mkSession({ id: freshLegacySessionId, userId }));
    await pool.query(
      `INSERT INTO turn_dispatches
         (dispatch_id,user_id,session_id,client_message_id,agent_id,request_hash,
          billing_request_id,status,outcome,owner_id,lease_until,terminal_at)
       VALUES ($1,912,$2,$3,'main',$4,$5,'terminal','interrupted','test-owner',NOW()-INTERVAL '3 hours',NOW()-INTERVAL '3 hours')`,
      [dead.dispatchId, dead.sessionId, dead.clientMessageId, "d".repeat(64), `billing-${dead.dispatchId}`],
    );
    await pool.query(
      `INSERT INTO turn_dispatches
         (dispatch_id,user_id,session_id,client_message_id,agent_id,request_hash,
          billing_request_id,status,owner_id,lease_until)
       VALUES ($1,912,$2,$3,'main',$4,$5,'accepted','test-owner',NOW()+INTERVAL '10 minutes')`,
      [accepted.dispatchId, accepted.sessionId, accepted.clientMessageId, "e".repeat(64), `billing-${accepted.dispatchId}`],
    );
    const persist = async (
      sessionId: string,
      clientMessageId: string | null,
      containerId: number,
    ) => {
      await persistGatewayLiveFrame(pool, {
        uid: 912n,
        sessionId,
        clientMessageId,
        agentContainerId: containerId,
        sessionKey: `agent:main:webchat:dm:${sessionId}`,
        frameSeq: 1,
        payload: JSON.stringify({
          type: "outbound.message",
          sessionKey: `agent:main:webchat:dm:${sessionId}`,
          frameSeq: 1,
          peer: { id: sessionId, kind: "dm" },
          clientMessageId,
          blocks: [{ kind: "text", text: sessionId }],
        }),
      });
    };
    await persist(dead.sessionId, dead.clientMessageId, 470);
    await persist(accepted.sessionId, accepted.clientMessageId, 471);
    await persist(freshLegacySessionId, null, 472);

    const rolloutSessionId = "s-retire-rollout";
    const rolloutDispatchId = randomUUID();
    await backend.upsertClientSession(mkSession({ id: rolloutSessionId, userId }));
    await pool.query(
      `INSERT INTO turn_dispatches
         (dispatch_id,user_id,session_id,client_message_id,agent_id,request_hash,
          billing_request_id,status,outcome,terminal_at)
       VALUES ($1,912,$2,'cm-retire-import','main',$3,$4,'terminal','crashed',NOW()-INTERVAL '3 hours')`,
      [rolloutDispatchId, rolloutSessionId, "f".repeat(64), `billing-${rolloutDispatchId}`],
    );
    await importRolloutLiveFrames(pool, {
      uid: 912n,
      sessionId: rolloutSessionId,
      clientMessageId: "cm-retire-import",
      dispatchId: rolloutDispatchId,
      attemptNo: 1,
      rolloutSha256: "ab".repeat(32),
      provenance: { threadId: "retire-import" },
      payloads: [JSON.stringify({ type: "outbound.message", blocks: [{ kind: "text", text: "import" }] })],
    });

    await pool.query(
      `UPDATE client_session_live_streams
          SET updated_at=NOW()-INTERVAL '3 hours'
        WHERE session_id=ANY($1::text[])`,
      [[dead.sessionId, accepted.sessionId, rolloutSessionId]],
    );

    const first = await retireDeadLiveStreams(pool, { minAgeMs: 60 * 60 * 1000 });
    assert.ok(first.retired >= 2, `expected dead + leftover retire, got ${first.retired}`);
    const second = await retireDeadLiveStreams(pool, { minAgeMs: 60 * 60 * 1000 });
    assert.equal(second.retired, 0);
    const retiredFlags = Object.fromEntries(
      (
        await pool.query<{ session_id: string; retired: boolean }>(
          `SELECT session_id,(provenance ? 'retired_at') AS retired
             FROM client_session_live_streams
            WHERE session_id=ANY($1::text[])`,
          [[dead.sessionId, accepted.sessionId, freshLegacySessionId, rolloutSessionId]],
        )
      ).rows.map((row) => [row.session_id, row.retired]),
    );
    assert.equal(retiredFlags[dead.sessionId], true);
    assert.equal(retiredFlags[freshLegacySessionId], true, "null-cmid leftover retires immediately");
    assert.equal(retiredFlags[accepted.sessionId], false);
    assert.equal(retiredFlags[rolloutSessionId], false);

    const deadPage = await readClientSessionLiveFrames(pool, dead.sessionId, userId, 0, 10);
    assert.ok(deadPage);
    assert.equal(deadPage.frames.length, 0, "terminal dispatch is not on the hot path");
    assert.deepEqual(deadPage.streamClientMessageIds, []);
    assert.equal(deadPage.hasTapeProjection, false);
    assert.equal(deadPage.tapeProjectionVersion, 0);
    const deadFrames = await pool.query(
      `SELECT 1 FROM client_session_live_frames f
         JOIN client_session_live_streams s ON s.stream_key=f.stream_key
        WHERE s.session_id=$1`,
      [dead.sessionId],
    );
    assert.equal(deadFrames.rowCount, 1, "retire must keep frames for forensics");

    const acceptedPage = await readClientSessionLiveFrames(pool, accepted.sessionId, userId, 0, 10);
    assert.ok(acceptedPage);
    assert.equal(acceptedPage.frames.length, 1);
    assert.deepEqual(acceptedPage.streamClientMessageIds, [accepted.clientMessageId]);

    const freshPage = await readClientSessionLiveFrames(pool, freshLegacySessionId, userId, 0, 10);
    assert.ok(freshPage);
    assert.equal(freshPage.frames.length, 0, "idle leftover without cmid is hidden from hydrate");
    const leftoverKept = await pool.query(
      `SELECT 1 FROM client_session_live_frames f
         JOIN client_session_live_streams s ON s.stream_key=f.stream_key
        WHERE s.session_id=$1`,
      [freshLegacySessionId],
    );
    assert.equal(leftoverKept.rowCount, 1, "hide/retire must keep leftover frames");

    const rolloutPage = await readClientSessionLiveFrames(pool, rolloutSessionId, userId, 0, 10);
    assert.ok(rolloutPage);
    assert.equal(rolloutPage.frames.length, 0, "terminal rollout is not on the hot path");
    assert.deepEqual(rolloutPage.streamClientMessageIds, []);
  });
  maybe("retired dead stream with content frames still pages those frames but drops streamClientMessageIds", async () => {
    const sessionId = "s-retire-keeps-content-frames";
    const userId = "c:913";
    const clientMessageId = "cm-retire-keeps-content";
    const dispatchId = randomUUID();
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    await pool.query(
      `INSERT INTO turn_dispatches
         (dispatch_id,user_id,session_id,client_message_id,agent_id,request_hash,
          billing_request_id,status,conflict_reason,owner_id,lease_until)
       VALUES ($1,913,$2,$3,'main',$4,$5,'manual_reconcile','stale-live-orphan','test-owner',NOW()-INTERVAL '3 hours')`,
      [dispatchId, sessionId, clientMessageId, "11".repeat(32), `billing-${dispatchId}`],
    );
    const payload1 = JSON.stringify({
      type: "outbound.message",
      sessionKey: `agent:main:webchat:dm:${sessionId}`,
      frameSeq: 1,
      peer: { id: sessionId, kind: "dm" },
      clientMessageId,
      blocks: [{ kind: "thinking", text: "only copy" }],
    });
    const payload2 = JSON.stringify({
      type: "outbound.message",
      sessionKey: `agent:main:webchat:dm:${sessionId}`,
      frameSeq: 2,
      peer: { id: sessionId, kind: "dm" },
      clientMessageId,
      blocks: [{ kind: "text", text: "sole surviving reply" }],
    });
    const base = {
      uid: 913n,
      sessionId,
      clientMessageId,
      agentContainerId: 480,
      sessionKey: `agent:main:webchat:dm:${sessionId}`,
    };
    await persistGatewayLiveFrame(pool, { ...base, frameSeq: 1, payload: payload1 });
    await persistGatewayLiveFrame(pool, { ...base, frameSeq: 2, payload: payload2 });
    await pool.query(
      `UPDATE client_session_live_streams SET updated_at=NOW()-INTERVAL '3 hours' WHERE session_id=$1`,
      [sessionId],
    );

    const before = await readClientSessionLiveFrames(pool, sessionId, userId, 0, 10);
    assert.ok(before);
    assert.equal(before.frames.length, 0, "manual_reconcile is not an open dispatch");
    assert.deepEqual(before.streamClientMessageIds, []);

    assert.equal((await retireDeadLiveStreams(pool, { minAgeMs: 60 * 60 * 1000 })).retired, 1);

    const after = await readClientSessionLiveFrames(pool, sessionId, userId, 0, 10);
    assert.ok(after);
    assert.equal(after.frames.length, 0);
    assert.deepEqual(after.streamClientMessageIds, []);
    assert.equal(after.hasTapeProjection, false);
    assert.equal(after.tapeProjectionVersion, 0);
    const kept = await pool.query(
      `SELECT 1 FROM client_session_live_frames f
         JOIN client_session_live_streams s ON s.stream_key=f.stream_key
        WHERE s.session_id=$1`,
      [sessionId],
    );
    assert.equal(kept.rowCount, 2, "retire must keep frames for forensics");
  });

  maybe("hides leftover live journals even while a session dispatch is in flight and when none are", async () => {
    const userId = "c:940";
    const inflight = {
      sessionId: "s-leftover-read-inflight",
      dispatchId: randomUUID(),
    };
    const idle = { sessionId: "s-leftover-read-idle" };
    await backend.upsertClientSession(mkSession({ id: inflight.sessionId, userId }));
    await backend.upsertClientSession(mkSession({ id: idle.sessionId, userId }));
    await pool.query(
      `INSERT INTO turn_dispatches
         (dispatch_id,user_id,session_id,client_message_id,agent_id,request_hash,
          billing_request_id,status,owner_id,lease_until)
       VALUES ($1,940,$2,'cm-leftover-inflight','main',$3,$4,'accepted','test-owner',NOW()+INTERVAL '1 minute')`,
      [inflight.dispatchId, inflight.sessionId, "a1".repeat(32), `billing-${inflight.dispatchId}`],
    );
    const persistLeftover = async (sessionId: string, containerId: number) => {
      await persistGatewayLiveFrame(pool, {
        uid: 940n,
        sessionId,
        clientMessageId: null,
        agentContainerId: containerId,
        sessionKey: `agent:main:webchat:dm:${sessionId}`,
        frameSeq: 1,
        payload: JSON.stringify({
          type: "outbound.message",
          sessionKey: `agent:main:webchat:dm:${sessionId}`,
          frameSeq: 1,
          peer: { id: sessionId, kind: "dm" },
          blocks: [{ kind: "delegate_progress", phase: "start", text: sessionId }],
        }),
      });
    };
    await persistLeftover(inflight.sessionId, 540);
    await persistLeftover(idle.sessionId, 541);

    const inflightPage = await readClientSessionLiveFrames(pool, inflight.sessionId, userId, 0, 10);
    assert.ok(inflightPage);
    assert.equal(inflightPage.frames.length, 0, "in-flight leftover must not hydrate");
    assert.deepEqual(inflightPage.streamClientMessageIds, []);
    const inflightRows = await pool.query(
      `SELECT 1 FROM client_session_live_frames f
         JOIN client_session_live_streams s ON s.stream_key=f.stream_key
        WHERE s.session_id=$1`,
      [inflight.sessionId],
    );
    assert.equal(inflightRows.rowCount, 1, "hide must not delete leftover frames");

    const idlePage = await readClientSessionLiveFrames(pool, idle.sessionId, userId, 0, 10);
    assert.ok(idlePage);
    assert.equal(idlePage.frames.length, 0, "idle leftover without cmid must not hydrate");
    const idleRows = await pool.query(
      `SELECT 1 FROM client_session_live_frames f
         JOIN client_session_live_streams s ON s.stream_key=f.stream_key
        WHERE s.session_id=$1`,
      [idle.sessionId],
    );
    assert.equal(idleRows.rowCount, 1, "hide must not delete leftover frames");
  });

  maybe("returns current open dispatch live-frames and hides leftover on the same session", async () => {
    const userId = "c:942";
    const sessionId = "s-leftover-open-dispatch-frames";
    const dispatchId = randomUUID();
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    await pool.query(
      `INSERT INTO turn_dispatches
         (dispatch_id,user_id,session_id,client_message_id,agent_id,request_hash,
          billing_request_id,status,owner_id,lease_until)
       VALUES ($1,942,$2,'cm-open-dispatch','main',$3,$4,'accepted','test-owner',NOW()+INTERVAL '1 minute')`,
      [dispatchId, sessionId, "a2".repeat(32), `billing-${dispatchId}`],
    );
    const sessionKey = `agent:main:webchat:dm:${sessionId}`;
    await persistGatewayLiveFrame(pool, {
      uid: 942n,
      sessionId,
      clientMessageId: "cm-open-dispatch",
      agentContainerId: 543,
      sessionKey,
      frameSeq: 1,
      payload: JSON.stringify({
        type: "outbound.message",
        sessionKey,
        frameSeq: 1,
        peer: { id: sessionId, kind: "dm" },
        clientMessageId: "cm-open-dispatch",
        blocks: [{ kind: "thinking", text: "current dispatch" }],
      }),
    });
    await persistGatewayLiveFrame(pool, {
      uid: 942n,
      sessionId,
      clientMessageId: null,
      agentContainerId: 544,
      sessionKey,
      frameSeq: 2,
      payload: JSON.stringify({
        type: "outbound.message",
        sessionKey,
        frameSeq: 2,
        peer: { id: sessionId, kind: "dm" },
        blocks: [{ kind: "delegate_progress", phase: "start", text: "leftover" }],
      }),
    });
    const page = await readClientSessionLiveFrames(pool, sessionId, userId, 0, 10);
    assert.ok(page);
    assert.equal(page.frames.length, 1, "current dispatch frames still hydrate");
    assert.equal(page.frames[0]!.streamKey, `dispatch:${dispatchId}:1`);
    assert.equal(
      (page.frames[0]!.payload as { blocks: Array<{ text: string }> }).blocks[0]!.text,
      "current dispatch",
    );
    assert.deepEqual(page.streamClientMessageIds, ["cm-open-dispatch"]);
    assert.equal(page.hasMoreBefore, false);
    const leftoverRows = await pool.query(
      `SELECT 1 FROM client_session_live_frames WHERE stream_key LIKE 'legacy:%' AND session_key=$1`,
      [sessionKey],
    );
    assert.equal(leftoverRows.rowCount, 1, "leftover frames stay in the table");
  });

  maybe("seek=tail returns last page; oversized after=0 pages forward from the head", async () => {
    const userId = "c:943";
    const sessionId = "s-live-frames-tail-hasMoreBefore";
    const dispatchId = randomUUID();
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    await pool.query(
      `INSERT INTO turn_dispatches
         (dispatch_id,user_id,session_id,client_message_id,agent_id,request_hash,
          billing_request_id,status,owner_id,lease_until)
       VALUES ($1,943,$2,'cm-tail','main',$3,$4,'accepted','test-owner',NOW()+INTERVAL '1 minute')`,
      [dispatchId, sessionId, "a3".repeat(32), `billing-${dispatchId}`],
    );
    const sessionKey = `agent:main:webchat:dm:${sessionId}`;
    const persist = async (frameSeq: number, text: string) => {
      await persistGatewayLiveFrame(pool, {
        uid: 943n,
        sessionId,
        clientMessageId: "cm-tail",
        agentContainerId: 545,
        sessionKey,
        frameSeq,
        payload: JSON.stringify({
          type: "outbound.message",
          sessionKey,
          frameSeq,
          peer: { id: sessionId, kind: "dm" },
          clientMessageId: "cm-tail",
          blocks: [{ kind: "text", text }],
        }),
      });
    };
    for (let seq = 1; seq <= 5; seq += 1) await persist(seq, `token-${seq}`);

    const tail = await readClientSessionLiveFrames(pool, sessionId, userId, 0, 2, { seekTail: true });
    assert.ok(tail);
    assert.equal(tail.frames.length, 2);
    assert.deepEqual(
      tail.frames.map((frame) => (frame.payload as { blocks: Array<{ text: string }> }).blocks[0]!.text),
      ["token-4", "token-5"],
    );
    assert.equal(tail.hasMore, false);
    assert.equal(tail.hasMoreBefore, true);
    assert.deepEqual(tail.streamClientMessageIds, ["cm-tail"]);

    const streamKey = `dispatch:${dispatchId}:1`;
    const values: string[] = [];
    const params: Array<string | number> = [streamKey, sessionKey];
    for (let seq = 6; seq <= 210; seq += 1) {
      const payload = JSON.stringify({
        type: "outbound.message",
        sessionKey,
        frameSeq: seq,
        peer: { id: sessionId, kind: "dm" },
        clientMessageId: "cm-tail",
        blocks: [{ kind: "text", text: `token-${seq}` }],
      });
      values.push(`($1,'gateway',545,$2,${seq},convert_to($${params.length + 1},'UTF8'),$${params.length + 2})`);
      params.push(payload, seq.toString(16).padStart(64, "0"));
    }
    await pool.query(
      `INSERT INTO client_session_live_frames
         (stream_key,source,agent_container_id,session_key,frame_seq,payload,payload_sha256)
       VALUES ${values.join(",")}`,
      params,
    );
    const oversized = await readClientSessionLiveFrames(pool, sessionId, userId, 0, 10);
    assert.ok(oversized);
    assert.equal(oversized.frames.length, 10, "after=0 on a large current dispatch pages from the head");
    assert.equal(oversized.hasMore, true);
    assert.equal(oversized.hasMoreBefore, false);
    assert.deepEqual(
      oversized.frames.map((frame) => (frame.payload as { blocks: Array<{ text: string }> }).blocks[0]!.text),
      Array.from({ length: 10 }, (_, i) => `token-${1 + i}`),
    );
  });

  maybe("retireDeadLiveStreams immediately retires null-cmid leftover with no in-flight dispatch and keeps frames", async () => {
    const sessionId = "s-leftover-retire-now";
    const userId = "c:941";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    await persistGatewayLiveFrame(pool, {
      uid: 941n,
      sessionId,
      clientMessageId: null,
      agentContainerId: 542,
      sessionKey: `agent:main:webchat:dm:${sessionId}`,
      frameSeq: 1,
      payload: JSON.stringify({
        type: "outbound.message",
        sessionKey: `agent:main:webchat:dm:${sessionId}`,
        frameSeq: 1,
        peer: { id: sessionId, kind: "dm" },
        blocks: [{ kind: "delegate_progress", phase: "start", text: "leftover" }],
      }),
    });
    const before = await pool.query<{ retired: boolean }>(
      `SELECT (provenance ? 'retired_at') AS retired
         FROM client_session_live_streams
        WHERE session_id=$1 AND user_id=$2`,
      [sessionId, userId],
    );
    assert.equal(before.rows[0]?.retired, false);
    // leftover is brand new — aged path (2h / 1h minAge) must not be what retires it
    const first = await retireDeadLiveStreams(pool, { minAgeMs: 60 * 60 * 1000 });
    assert.ok(first.retired >= 1);
    const state = await pool.query<{ retired: boolean }>(
      `SELECT (provenance ? 'retired_at') AS retired
         FROM client_session_live_streams
        WHERE session_id=$1 AND user_id=$2`,
      [sessionId, userId],
    );
    assert.equal(state.rows[0]?.retired, true);
    const frames = await pool.query(
      `SELECT 1 FROM client_session_live_frames f
         JOIN client_session_live_streams s ON s.stream_key=f.stream_key
        WHERE s.session_id=$1`,
      [sessionId],
    );
    assert.equal(frames.rowCount, 1, "retire must keep leftover frames in table");
    await retireDeadLiveStreams(pool, { minAgeMs: 60 * 60 * 1000 });
    const state2 = await pool.query<{ retired: boolean }>(
      `SELECT (provenance ? 'retired_at') AS retired
         FROM client_session_live_streams
        WHERE session_id=$1 AND user_id=$2`,
      [sessionId, userId],
    );
    assert.equal(state2.rows[0]?.retired, true);
  });
});

describe("pgSessionsBackend §9 并发(双连接 barrier)", () => {
  maybe("N 并发 append:零丢消息、_seq 唯一严格递增", async () => {
    await backend.upsertClientSession(mkSession());
    const N = 8;
    const results = await Promise.all(
      Array.from({ length: N }, (_, i) =>
        backend.appendServerAuthoredMessage("s-1", "u-1", { id: `c-${i}`, role: "assistant", text: `m${i}` }),
      ),
    );
    assert.ok(results.every((r) => r.applied), "全部 append 应成功");
    const got = await backend.getClientSession("s-1", "u-1");
    const seqs = (got!.messages as MessageLike[]).map((m) => m._seq as number).sort((a, b) => a - b);
    // 唯一
    assert.equal(new Set(seqs).size, seqs.length, "_seq 必须唯一");
    // 严格递增
    for (let i = 1; i < seqs.length; i++) assert.ok(seqs[i] > seqs[i - 1]);
    // 零丢:N 条 server 消息都在
    const ids = new Set((got!.messages as MessageLike[]).map((m) => m.id));
    for (let i = 0; i < N; i++) assert.ok(ids.has(`c-${i}`), `缺 c-${i}`);
  });

  maybe("appendForRequest vs appendCostCredits 并发双 miss → advisory 下恒收敛", async () => {
    await backend.upsertClientSession(mkSession());
    // 同 (requestId,userId) 并发:advisory_xact_lock 串行化 → 无论哪序,终态收敛
    await Promise.all([
      backend.appendServerAuthoredMessageForRequest("req-Z", "s-1", "u-1", { id: "srv-Z", role: "assistant" } as MessageLike & { id: string }),
      backend.appendCostCredits("req-Z", "u-1", "999"),
    ]);
    // 不变量:map 恰一行、pending 空(绝不并存)、成本落到消息
    const map = await pool.query("SELECT 1 FROM server_authored_request_map WHERE request_id=$1 AND user_id=$2", ["req-Z", "u-1"]);
    assert.equal(map.rowCount, 1);
    const pend = await pool.query("SELECT 1 FROM pending_usage_patches WHERE request_id=$1", ["req-Z"]);
    assert.equal(pend.rowCount, 0);
    const got = await backend.getClientSession("s-1", "u-1");
    const msg = (got!.messages as MessageLike[]).find((m) => m.id === "srv-Z") as MessageLike & { usage?: Record<string, unknown> };
    assert.equal(msg.usage?.costCredits, "999");
  });

  maybe("并发 upsert stale 竞态:恰一个 applied,另一个 rejected_stale", async () => {
    await backend.upsertClientSession(mkSession({ updatedAt: 1000 }));
    // BLOCKER-1:首建 updated_at 现取 MAX(客户端, 服务端 now) → 读回真实存库版本作 baseSyncedAt
    // (两并发都以它进入)。FOR UPDATE 串行:先者 applied 并 bump 版本,后者在锁下见版本已推进
    // → rejected_stale。
    const base = (await backend.getClientSession("s-1", "u-1"))!.updatedAt;
    const [a, b] = await Promise.all([
      backend.upsertClientSession(mkSession({ title: "A", updatedAt: base + 1 }), base),
      backend.upsertClientSession(mkSession({ title: "B", updatedAt: base + 1 }), base),
    ]);
    const outcomes = [a, b].sort();
    assert.deepEqual(outcomes, ["applied", "rejected_stale"]);
  });

  maybe("BLOCKER-1 双连接首建竞态 barrier:updatedAt=0 并发首建 → 恰一 applied 一 rejected_stale", async () => {
    // 全新 id、无既有行、两并发首建、baseSyncedAt 默认 0、updatedAt=0。修前两者都 store 0 →
    // 后者 ON CONFLICT WHERE 0<=0 命中 → 双 applied(双写击穿)。修后:先者 store MAX(0,now)=now,
    // 后者在 FOR UPDATE/ON CONFLICT 串行下见 now>0(>baseSyncedAt 0)→ 哨兵 ROLLBACK → rejected_stale。
    const [a, b] = await Promise.all([
      backend.upsertClientSession(mkSession({ id: "s-race1", title: "A", updatedAt: 0 })),
      backend.upsertClientSession(mkSession({ id: "s-race1", title: "B", updatedAt: 0 })),
    ]);
    assert.deepEqual([a, b].sort(), ["applied", "rejected_stale"]);
    // 恰一行落库,updated_at 是服务端时钟(≠0)。
    const got = await backend.getClientSession("s-race1", "u-1");
    assert.ok(got && got.updatedAt > 0, "落库版本应是服务端时钟(>0)");
  });

  maybe("MAJOR-1 appendForRequest × sweepGc 交错:锁序统一(session→map→pending)无死锁,状态收敛", async () => {
    await backend.upsertClientSession(mkSession({ id: "s-lock", userId: "u-1" }));
    // 预置若干"老" pending/map(8d 前)触发 sweepGc 实际删除,制造与 appendForRequest 的 map/pending
    // 锁争用面(修前 appendForRequest 锁序 pending→map 与 sweepGc 的 map→pending 反序 → 死锁环)。
    const oldTs = Date.now() - 8 * 24 * 60 * 60_000;
    for (let i = 0; i < 20; i++) {
      await pool.query(
        "INSERT INTO server_authored_request_map (request_id, user_id, session_id, msg_id, written_at) VALUES ($1,$2,$3,$4,$5)",
        [`gcmap-${i}`, "u-1", "s-lock", `gm-${i}`, oldTs],
      );
      await pool.query(
        "INSERT INTO pending_usage_patches (request_id, user_id, cost_credits, created_at) VALUES ($1,$2,$3,$4)",
        [`gcpend-${i}`, "u-1", "1", oldTs],
      );
    }
    // 并发:多路 appendForRequest + appendCostCredits(锁 map→pending)与 sweepGc(删 map→pending)交错。
    const ops: Promise<unknown>[] = [];
    for (let i = 0; i < 12; i++) {
      ops.push(
        backend.appendServerAuthoredMessageForRequest(`fr-${i}`, "s-lock", "u-1", {
          id: `srv-fr-${i}`,
          role: "assistant",
        } as MessageLike & { id: string }),
      );
      ops.push(backend.appendCostCredits(`fr-${i}`, "u-1", "5"));
      ops.push(backend.sweepUsageAggregationGc());
    }
    const settled = await Promise.allSettled(ops);
    const deadlocks = settled.filter((s) => {
      if (s.status !== "rejected") return false;
      const r = (s as PromiseRejectedResult).reason as { code?: string; message?: string } | undefined;
      return r?.code === "40P01" || /deadlock/i.test(String(r?.message ?? r ?? ""));
    });
    assert.equal(deadlocks.length, 0, "锁序统一后不应出现死锁(40P01)");
    // 收敛:每个 fr-i 的 map 恰一行、pending 无残留(append drain 或 cost hit 后必无 pending)。
    for (let i = 0; i < 12; i++) {
      const map = await pool.query("SELECT 1 FROM server_authored_request_map WHERE request_id=$1 AND user_id=$2", [`fr-${i}`, "u-1"]);
      assert.equal(map.rowCount, 1, `fr-${i} map 应恰一行`);
      const pend = await pool.query("SELECT 1 FROM pending_usage_patches WHERE request_id=$1", [`fr-${i}`]);
      assert.equal(pend.rowCount, 0, `fr-${i} pending 不应残留`);
    }
  });

  maybe("MAJOR-2 delete × costCredits barrier:并发不产生孤儿 pending", async () => {
    await backend.upsertClientSession(mkSession({ id: "s-dc", userId: "u-1" }));
    await backend.appendServerAuthoredMessageForRequest("req-dc", "s-dc", "u-1", {
      id: "srv-dc",
      role: "assistant",
    } as MessageLike & { id: string });
    // 并发软删 + late-cost:两者在 client_sessions 行锁上串行。cost 先 → patch(applied);
    // delete 先 → cost 见软删 → noop。两序都不 park。
    const [, costRes] = await Promise.all([
      backend.deleteClientSession("s-dc", "u-1"),
      backend.appendCostCredits("req-dc", "u-1", "77"),
    ]);
    assert.ok(
      costRes.applied === "patched" || costRes.applied === "noop",
      `cost 结果应为 patched/noop,实为 ${costRes.applied}`,
    );
    const pend = await pool.query("SELECT 1 FROM pending_usage_patches WHERE request_id=$1", ["req-dc"]);
    assert.equal(pend.rowCount, 0, "并发 delete × cost 不应产生孤儿 pending");
  });
});

describe("startSessionsGcSweeper advisory lease", () => {
  maybe("持锁者独占执行,备者竞不到锁", async () => {
    let statsCount = 0;
    let reportFirstSweep!: () => void;
    let rejectFirstSweep!: (error: unknown) => void;
    const firstSweep = new Promise<void>((resolve, reject) => {
      reportFirstSweep = resolve;
      rejectFirstSweep = reject;
    });
    const s1 = startSessionsGcSweeper({
      pool, intervalMs: 50, recompeteMs: 50,
      onStats: () => { statsCount++; reportFirstSweep(); },
      onError: rejectFirstSweep,
    });
    try {
      // Wait for the real completed sweep, not an assumed 200ms scheduling budget.
      await firstSweep;
      // 备者:同一固定 key 竞不到 → 不成为持有者(直接探测)
      const probe = await pool.query("SELECT pg_try_advisory_lock(hashtextextended('oc_sessions_sweep_gc',0)) AS ok");
      assert.equal(probe.rows[0].ok, false, "s1 持锁期间他人不应竞到");
    } finally {
      await s1.stop();
    }
    // stop 后锁释放 → 现在能竞到
    const probe2 = await pool.query("SELECT pg_try_advisory_lock(hashtextextended('oc_sessions_sweep_gc',0)) AS ok");
    assert.equal(probe2.rows[0].ok, true, "stop 后锁应释放");
    await pool.query("SELECT pg_advisory_unlock(hashtextextended('oc_sessions_sweep_gc',0))");
    assert.ok(statsCount >= 1, "持锁者应至少跑过一轮 sweep");
  });
});

// ── 2026-07-16 巡检批:lossless 收尾 GC 语义闭合 ────────────────────────────────
// 生产事实:345 行带 key 的 pending 全部对应已结算请求(45 行可折叠 / 300 行读路径
// 永不可达);215/233 盘 finalized tape 的原始分片(72MB)从未回收。本组断言三条新
// 语义:晚到折叠(收敛单一权威)、不可达超期清除、finalize 后 parts 兜底清扫。
describe("sweepUsageAggregationGc lossless 收尾闭合", () => {
  const HOUR = 60 * 60_000;
  const DAY = 24 * HOUR;

  /** 造一盘最小 finalized tape,返回其坐标(不走 stage/finalize 全流程,直插表)。 */
  async function seedFinalizedTape(args: {
    sessionId: string;
    userId: string;
    turnKey: string;
    finalizedAt?: number;
  }): Promise<{ tapeId: string; billingAnchorId: string }> {
    const tapeId = sha256(`gc-tape\0${args.turnKey}`);
    const billingAnchorId = `anchor-${args.turnKey.slice(0, 8)}`;
    await pool.query(
      `INSERT INTO client_session_turn_tapes
         (session_id, user_id, tape_id, agent_id, turn_index, status, turn_key,
          tape_sha256, total_bytes, part_count, created_at, billing_anchor_id, finalized_at)
       VALUES ($1,$2,$3,'main',1,'completed',$4,$5,1,1,$6,$7,$8)`,
      [
        args.sessionId,
        args.userId,
        tapeId,
        args.turnKey,
        sha256(tapeId),
        Date.now() - 3 * HOUR,
        billingAnchorId,
        args.finalizedAt ?? Date.now() - 3 * HOUR,
      ],
    );
    return { tapeId, billingAnchorId };
  }

  async function seedKeyedPending(args: {
    requestId: string;
    userId: string;
    turnKey?: string | null;
    parentTurnKey?: string | null;
    cost: string;
    ageMs: number;
    delegateAgentId?: string | null;
  }): Promise<void> {
    await pool.query(
      `INSERT INTO pending_usage_patches
         (request_id, user_id, session_id, delegate_agent_id, turn_key, parent_turn_key, cost_credits, created_at)
       VALUES ($1,$2,NULL,$3,$4,$5,$6,$7)`,
      [
        args.requestId,
        args.userId,
        args.delegateAgentId ?? null,
        args.turnKey ?? null,
        args.parentTurnKey ?? null,
        args.cost,
        Date.now() - args.ageMs,
      ],
    );
  }

  maybe("晚到折叠:aged 带 key 行折进 cost components 后删,坐标取 finalized tape anchor", async () => {
    const userId = "u-gc-fold";
    const sessionId = "s-gc-fold";
    const turnKey = "b".repeat(64);
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = await seedFinalizedTape({ sessionId, userId, turnKey });
    // 晚到成本(2h 前 stage;错过 finalize 内折叠时机)——一条 turn_key 直挂,一条
    // parent_turn_key 挂(delegate 归因形态)。
    await seedKeyedPending({ requestId: "gc-fold-1", userId, turnKey, cost: "42", ageMs: 2 * HOUR });
    await seedKeyedPending({
      requestId: "gc-fold-2", userId, parentTurnKey: turnKey, cost: "8",
      ageMs: 2 * HOUR, delegateAgentId: "reviewer",
    });

    const stats = await backend.sweepUsageAggregationGc();
    assert.equal(stats.pendingFolded, 2, "两条晚到成本都应折叠");
    assert.equal(stats.pendingFoldAnomaly, 0);

    const comps = await pool.query<{ request_id: string; cost_credits: string; tape_id: string; billing_anchor_id: string; delegate_agent_id: string | null }>(
      `SELECT request_id, cost_credits::text, tape_id, billing_anchor_id, delegate_agent_id
         FROM turn_tape_cost_components WHERE user_id=$1 ORDER BY request_id`,
      [userId],
    );
    assert.equal(comps.rowCount, 2);
    assert.equal(comps.rows[0]!.tape_id, tape.tapeId);
    assert.equal(comps.rows[0]!.billing_anchor_id, tape.billingAnchorId);
    assert.equal(comps.rows[0]!.cost_credits, "42");
    assert.equal(comps.rows[1]!.cost_credits, "8");
    assert.equal(comps.rows[1]!.delegate_agent_id, "reviewer");
    const left = await pool.query("SELECT 1 FROM pending_usage_patches WHERE user_id=$1", [userId]);
    assert.equal(left.rowCount, 0, "折叠完成后 pending 应清空");
  });

  maybe("折叠原子换源:sweep 后水合积分徽章不变(单一权威收敛,无双计)", async () => {
    const userId = "u-gc-hydrate";
    const sessionId = "s-gc-hydrate";
    const turnKey = "c".repeat(64);
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    // 真实全流程:先 park 晚到成本用的 key,再 stage+finalize 一盘真 tape。
    const tape = buildTape({
      sessionId, agentId: "main", turnIndex: 1, status: "completed", turnKey,
      text: "答案", createdAt: Date.now() - 2 * HOUR, requestId: "gc-hyd-top",
      usage: { inputTokens: 1, outputTokens: 1 },
    });
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }
    await backend.finalizeLosslessTurnTape(userId, tape.finalize);
    // finalize 后才落的成本 locator(生产形态:settle 路径 stageUsageCostLocator 在
    // tape finalize 之后写入,错过 finalize 内折叠;appendCostCredits 主路径此时会直折,
    // 不经 pending)。直插 pending 复现该形态,读路径此刻靠 UNION 兜底显示。
    await seedKeyedPending({ requestId: "gc-hyd-late", userId, turnKey, cost: "13", ageMs: 2 * HOUR });
    const costOf = async (): Promise<string> => {
      const s = await backend.getClientSession(sessionId, userId);
      const anchor = (s!.messages as MessageLike[]).find((m) => m.role === "assistant")!;
      return String((anchor.usage as Record<string, unknown>).costCredits);
    };
    assert.equal(await costOf(), "13", "折叠前:pending UNION 兜底显示");
    const stats = await backend.sweepUsageAggregationGc();
    assert.equal(stats.pendingFolded, 1);
    assert.equal(await costOf(), "13", "折叠后:component 显示,徽章金额不变");
  });

  maybe("折叠异常:同 (request_id,user_id) 已有坐标不符的 component → 保留并计数", async () => {
    const userId = "u-gc-anomaly";
    const sessionId = "s-gc-anomaly";
    const turnKey = "d".repeat(64);
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = await seedFinalizedTape({ sessionId, userId, turnKey });
    // 同 request 已有指向"另一盘 tape"的 component(坐标不符)。
    const otherKey = "e".repeat(64);
    const other = await seedFinalizedTape({ sessionId, userId, turnKey: otherKey });
    await pool.query(
      `INSERT INTO turn_tape_cost_components
         (request_id, user_id, session_id, tape_id, billing_anchor_id, cost_credits, delegate_agent_id, updated_at)
       VALUES ('gc-anomaly-1',$1,$2,$3,$4,99,NULL,$5)`,
      [userId, sessionId, other.tapeId, other.billingAnchorId, Date.now()],
    );
    await seedKeyedPending({ requestId: "gc-anomaly-1", userId, turnKey, cost: "42", ageMs: 2 * HOUR });

    const stats = await backend.sweepUsageAggregationGc();
    assert.equal(stats.pendingFoldAnomaly, 1, "坐标不符必须计入异常");
    const pending = await pool.query("SELECT 1 FROM pending_usage_patches WHERE request_id='gc-anomaly-1'");
    assert.equal(pending.rowCount, 1, "异常行必须保留待人工核对");
    const comp = await pool.query<{ cost_credits: string }>(
      "SELECT cost_credits::text FROM turn_tape_cost_components WHERE request_id='gc-anomaly-1' AND user_id=$1",
      [userId],
    );
    assert.equal(comp.rows[0]!.cost_credits, "99", "既有 component 不可被覆盖");
    void tape;
  });

  maybe("不可达清除:无任何 finalized tape 匹配的带 key 行,7d 后删、7d 内留", async () => {
    const userId = "u-gc-orphan";
    await seedKeyedPending({ requestId: "gc-orphan-old", userId, turnKey: "f".repeat(64), cost: "1", ageMs: 8 * DAY });
    await seedKeyedPending({ requestId: "gc-orphan-new", userId, turnKey: "0".repeat(64), cost: "2", ageMs: 2 * DAY });
    const stats = await backend.sweepUsageAggregationGc();
    assert.equal(stats.pendingUnreachableExpired, 1, "只清 7d 以上的不可达行");
    const rows = await pool.query<{ request_id: string }>(
      "SELECT request_id FROM pending_usage_patches WHERE user_id=$1",
      [userId],
    );
    assert.deepEqual(rows.rows.map((r) => r.request_id), ["gc-orphan-new"]);
  });

  maybe("parts 兜底清扫:finalized tape 的 48h+ 分片删,新分片与未 finalize 的留", async () => {
    const userId = "u-gc-parts";
    const sessionId = "s-gc-parts";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const done = await seedFinalizedTape({ sessionId, userId, turnKey: "1".repeat(64) });
    // 未 finalize 的 tape(上传中断形态)。
    const stagingTapeId = sha256("gc-tape-staging");
    await pool.query(
      `INSERT INTO client_session_turn_tapes
         (session_id, user_id, tape_id, agent_id, turn_index, status, turn_key,
          tape_sha256, total_bytes, part_count, created_at)
       VALUES ($1,$2,$3,'main',2,'completed',$4,$5,1,1,$6)`,
      [sessionId, userId, stagingTapeId, "2".repeat(64), sha256(stagingTapeId), Date.now() - 3 * DAY],
    );
    const seedPart = (tapeId: string, idx: number, ageMs: number) =>
      pool.query(
        `INSERT INTO client_session_turn_tape_parts
           (session_id, user_id, tape_id, part_index, part_sha256, payload, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [sessionId, userId, tapeId, idx, sha256(`p${idx}`), Buffer.from("x"), Date.now() - ageMs],
      );
    await seedPart(done.tapeId, 0, 3 * DAY); // finalized + 老 → 删
    await seedPart(done.tapeId, 1, 1 * HOUR); // finalized + 新(理论重放窗口)→ 留
    await seedPart(stagingTapeId, 0, 3 * DAY); // 未 finalize → 留(等 finalize 消费)
    const stats = await backend.sweepUsageAggregationGc();
    assert.equal(stats.tapePartsPurged, 1);
    const left = await pool.query<{ tape_id: string; part_index: number }>(
      "SELECT tape_id, part_index FROM client_session_turn_tape_parts WHERE user_id=$1 ORDER BY tape_id, part_index",
      [userId],
    );
    assert.equal(left.rowCount, 2);
    assert.ok(
      left.rows.every((r) => (r.tape_id === done.tapeId ? r.part_index === 1 : r.part_index === 0)),
      "只删 finalized+超期分片",
    );
  });
});

describe("durable turn dispatch(RFC §2.1 受理 / §2.4 收敛 / §2.5 状态展示 / §7.9 late tape)", () => {
  const UID = 9n;
  const CUSER = "c:9";

  function admitInput(over: Partial<Parameters<PgSessionsBackend["admitUserTurn"]>[0]> = {}) {
    const cmid = (over.clientMessageId as string | undefined) ?? "cm-dd-1";
    return {
      uid: UID,
      sessionUserId: CUSER,
      sessionId: "s-dd-admit-1",
      clientMessageId: cmid,
      agentId: "main",
      model: "gpt-5.6-sol",
      requestHash: "h".repeat(64),
      billingRequestId: `brq-${cmid}`,
      dispatchId: randomUUID(),
      ownerId: "conn-A",
      message: { id: cmid, role: "user", text: "hi", ts: 1_783_950_000_000 } as MessageLike & { id: string },
      ...over,
    };
  }

  async function seedRecoverableSource(args: {
    sessionId: string;
    sourceClientMessageId: string;
    automaticRecovery?: boolean;
    inlineError?: boolean;
    record?: MessageLike;
    records?: MessageLike[];
    tapeStatus?: "completed" | "crashed" | "interrupted";
    waiveReason?: "idle_timeout" | "turn_limit" | null;
    errorCode?: string;
    /** Client PUT strips `_routing`; automatic scheduling needs the admitted
     * source row, so opt into admitUserTurn when the sweep must schedule. */
    admitSource?: boolean;
  }): Promise<void> {
    const tapeId = sha256(`recoverable-tape\0${args.sessionId}\0${args.sourceClientMessageId}`);
    const turnKey = sha256(`recoverable-turn\0${args.sessionId}\0${args.sourceClientMessageId}`);
    const sourceMessage = {
      id: args.sourceClientMessageId,
      role: "user",
      text: "source",
      ts: 1,
      _routing: { model: "gpt-5.6-sol", effortLevel: null, teamMode: false },
      ...(args.automaticRecovery ? { _automaticRecovery: true } : {}),
    } as MessageLike & { id: string };
    if (args.admitSource) {
      const admission = await backend.admitUserTurn(admitInput({
        sessionId: args.sessionId,
        clientMessageId: args.sourceClientMessageId,
        billingRequestId: `brq-${args.sourceClientMessageId}`,
        message: sourceMessage,
      }));
      assert.equal(admission.kind, "admitted");
    } else {
      await backend.upsertClientSession(mkSession({
        id: args.sessionId,
        userId: CUSER,
        messages: [sourceMessage] as MessageLike[],
      }));
    }
    await backend.appendServerAuthoredMessage(
      args.sessionId,
      CUSER,
      args.inlineError === false
        ? {
            id: `anchor-${args.sourceClientMessageId}`,
            role: "assistant",
            ts: 2,
            _turnTapeId: tapeId,
            _turnTapeComplete: true,
            _turnTapeRecordCount: 1,
          }
        : {
            id: `err-${args.sourceClientMessageId}`,
            role: "assistant",
            text: "temporary upstream failure",
            ts: 2,
            _turnTapeId: tapeId,
            _clientMessageId: args.sourceClientMessageId,
            _errorCode: args.errorCode ?? "upstream_failed",
          },
    );
    await pool.query(
      `INSERT INTO client_session_turn_tapes
         (session_id,user_id,tape_id,agent_id,turn_index,status,turn_key,tape_sha256,
          total_bytes,part_count,created_at,finalized_at,client_message_id,waive_reason)
       VALUES ($1,$2,$3,'main',1,$4,$5,$6,1,1,1,1,$7,$8)`,
      [
        args.sessionId,
        CUSER,
        tapeId,
        args.tapeStatus ?? "crashed",
        turnKey,
        sha256(tapeId),
        args.sourceClientMessageId,
        args.waiveReason ?? null,
      ],
    );
    let records: MessageLike[] = args.records ?? [args.record ?? {
      id: `thinking-${args.sourceClientMessageId}`,
      role: "thinking",
      text: "durable process",
      ts: 2,
      _clientMessageId: args.sourceClientMessageId,
    }];
    if (
      args.inlineError !== false &&
      !records.some((record) =>
        record.role === "assistant" && typeof record._errorCode === "string")
    ) {
      records = [
        ...records,
        {
          id: `terminal-${args.sourceClientMessageId}`,
          role: "assistant",
          text: "temporary upstream failure",
          ts: 3,
          _clientMessageId: args.sourceClientMessageId,
          _errorCode: args.errorCode ?? "upstream_failed",
        },
      ];
    }
    for (let ordinal = 0; ordinal < records.length; ordinal++) {
      const record = records[ordinal]!;
      const payload = Buffer.from(JSON.stringify(record), "utf8");
      await pool.query(
        `INSERT INTO client_session_turn_tape_records
           (session_id,user_id,tape_id,msg_id,ordinal,role,ts,content_sha256,payload)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          args.sessionId,
          CUSER,
          tapeId,
          record.id,
          ordinal,
          record.role,
          record.ts,
          sha256(payload),
          payload,
        ],
      );
    }
  }

  maybe("lossless anchor recovery trusts interrupted tape waiver without hot error metadata", async () => {
    const sessionId = "s-dd-recovery-lossless-waiver";
    const sourceClientMessageId = "cm-dd-recovery-lossless-waiver";
    await seedRecoverableSource({
      sessionId,
      sourceClientMessageId,
      inlineError: false,
      tapeStatus: "interrupted",
      waiveReason: "idle_timeout",
    });
    const identity = turnRecoveryIdentity(sessionId, sourceClientMessageId);
    const recovered = await backend.admitUserTurn(admitInput({
      sessionId,
      clientMessageId: identity.clientMessageId,
      billingRequestId: `brq-${identity.clientMessageId}`,
      message: {
        id: identity.clientMessageId,
        role: "user",
        text: "manual checkpoint",
        ts: 3,
      } as MessageLike & { id: string },
      recovery: {
        sourceClientMessageId,
        mode: "checkpoint",
        automatic: false,
      },
    }));
    assert.equal(recovered.kind, "admitted");
  });

  async function seedLeftoverProcessFrames(
    sessionId: string,
    sourceClientMessageId: string,
  ): Promise<void> {
    const streamKey = `legacy:1:recovery-leftover:${sessionId}`;
    await pool.query(
      `INSERT INTO client_session_live_streams
         (stream_key,session_id,user_id,client_message_id,agent_container_id,source,projection_source,terminal_status)
       VALUES ($1,$2,$3,$4,1,'gateway','tape','crashed')`,
      [streamKey, sessionId, CUSER, sourceClientMessageId],
    );
    const payload = Buffer.from(JSON.stringify({
      type: "outbound.message",
      blocks: [
        { kind: "thinking", text: "checking leftover" },
        { kind: "text", text: "partial progress" },
        { kind: "tool_use", toolName: "Bash" },
      ],
    }), "utf8");
    await pool.query(
      `INSERT INTO client_session_live_frames
         (stream_key,source,agent_container_id,session_key,frame_seq,payload,payload_sha256)
       VALUES ($1,'gateway',1,$2,1,$3,$4)`,
      [streamKey, `agent:main:webchat:dm:${sessionId}`, payload, sha256(payload)],
    );
  }

  maybe("SERVICE_RESTART error-only tape uses leftover live frames as checkpoint", async () => {
    const sessionId = "s-dd-recovery-sr-leftover";
    const sourceClientMessageId = "cm-dd-recovery-sr-leftover";
    await seedRecoverableSource({
      sessionId,
      sourceClientMessageId,
      tapeStatus: "crashed",
      errorCode: "SERVICE_RESTART",
      records: [{
        id: `err-${sourceClientMessageId}`,
        role: "assistant",
        text: "任务因服务重启中断，此前已生成的过程已完整保留",
        ts: 2,
        _isError: true,
        _errorCode: "SERVICE_RESTART",
        _clientMessageId: sourceClientMessageId,
      }],
    });
    const identity = turnRecoveryIdentity(sessionId, sourceClientMessageId);
    const withoutLeftover = await backend.admitUserTurn(admitInput({
      sessionId,
      clientMessageId: identity.clientMessageId,
      billingRequestId: `brq-${identity.clientMessageId}-miss`,
      dispatchId: randomUUID(),
      message: {
        id: identity.clientMessageId,
        role: "user",
        text: "manual checkpoint",
        ts: 3,
      } as MessageLike & { id: string },
      recovery: {
        sourceClientMessageId,
        mode: "checkpoint",
        automatic: false,
      },
    }));
    assert.deepEqual(withoutLeftover, {
      kind: "recovery_conflict",
      reason: "recovery_mode_mismatch",
    });

    await seedLeftoverProcessFrames(sessionId, sourceClientMessageId);
    const recovered = await backend.admitUserTurn(admitInput({
      sessionId,
      clientMessageId: identity.clientMessageId,
      billingRequestId: `brq-${identity.clientMessageId}`,
      dispatchId: randomUUID(),
      message: {
        id: identity.clientMessageId,
        role: "user",
        text: "manual checkpoint",
        ts: 3,
      } as MessageLike & { id: string },
      recovery: {
        sourceClientMessageId,
        mode: "checkpoint",
        automatic: false,
      },
    }));
    assert.equal(recovered.kind, "admitted");
  });

  maybe("SERVICE_RESTART leftover with live progress refuses automatic recovery", async () => {
    const sessionId = "s-dd-recovery-sr-leftover-auto";
    const sourceClientMessageId = "cm-dd-recovery-sr-leftover-auto";
    await seedRecoverableSource({
      sessionId,
      sourceClientMessageId,
      tapeStatus: "crashed",
      errorCode: "SERVICE_RESTART",
      records: [{
        id: `err-${sourceClientMessageId}`,
        role: "assistant",
        text: "任务因服务重启中断",
        ts: 2,
        _isError: true,
        _errorCode: "SERVICE_RESTART",
        _clientMessageId: sourceClientMessageId,
      }],
    });
    await seedLeftoverProcessFrames(sessionId, sourceClientMessageId);
    const identity = turnRecoveryAttemptIdentity(sessionId, sourceClientMessageId, 1);
    const recovered = await backend.admitUserTurn(admitInput({
      sessionId,
      clientMessageId: identity.clientMessageId,
      billingRequestId: `brq-${identity.clientMessageId}`,
      dispatchId: randomUUID(),
      message: {
        id: identity.clientMessageId,
        role: "user",
        text: "automatic checkpoint",
        ts: 3,
      } as MessageLike & { id: string },
      recovery: {
        sourceClientMessageId,
        mode: "checkpoint",
        automatic: true,
        rootClientMessageId: sourceClientMessageId,
        attempt: 1,
        max: 10,
      },
    }));
    assert.deepEqual(recovered, {
      kind: "recovery_conflict",
      reason: "automatic_checkpoint_unsafe",
    });
  });

  // OCV5-317 (#b6df9aee): Box Claude finished Read/Bash/Skill, then the next
  // model call failed. Bash carries no gateway effect proof, but nothing is
  // re-run by a checkpoint continuation, so automatic recovery is admitted.
  for (const [label, bashCompleted, expected] of [
    ["admits", true, "admitted"],
    ["still refuses an open tool for", false, "recovery_conflict"],
  ] as const) {
    maybe(`OCV5-317 ${label} a model-plane failure after settled tools`, async () => {
      const sessionId = `s-ocv5-317-${bashCompleted ? "settled" : "open"}`;
      const sourceClientMessageId = `cm-ocv5-317-${bashCompleted ? "settled" : "open"}`;
      await seedRecoverableSource({
        sessionId,
        sourceClientMessageId,
        tapeStatus: "completed",
        errorCode: "ENGINE_ERROR",
        records: [{
          id: `tool-bash-${sourceClientMessageId}`,
          role: "tool",
          text: "3\nhost-ok",
          ts: 2,
          toolUseId: `toolu_bash_${bashCompleted ? "s" : "o"}`,
          toolName: "Bash",
          status: bashCompleted ? "completed" : "executing",
          _completed: bashCompleted,
          _clientMessageId: sourceClientMessageId,
        }, {
          id: `err-${sourceClientMessageId}`,
          role: "assistant",
          text: "API Error: 409",
          ts: 3,
          _errorCode: "ENGINE_ERROR",
          _clientMessageId: sourceClientMessageId,
        }] as MessageLike[],
      });
      const identity = turnRecoveryAttemptIdentity(sessionId, sourceClientMessageId, 1);
      const recovered = await backend.admitUserTurn(admitInput({
        sessionId,
        clientMessageId: identity.clientMessageId,
        billingRequestId: `brq-${identity.clientMessageId}`,
        dispatchId: randomUUID(),
        message: {
          id: identity.clientMessageId,
          role: "user",
          text: "automatic checkpoint",
          ts: 4,
        } as MessageLike & { id: string },
        recovery: {
          sourceClientMessageId,
          mode: "checkpoint",
          automatic: true,
          rootClientMessageId: sourceClientMessageId,
          attempt: 1,
          max: 10,
        },
      }));
      assert.equal(recovered.kind, expected, String((recovered as { reason?: unknown }).reason));
    });
  }

  maybe("lossless waiver recovery retains automatic checkpoint safety gate", async () => {
    const sessionId = "s-dd-recovery-lossless-unsafe";
    const sourceClientMessageId = "cm-dd-recovery-lossless-unsafe";
    await seedRecoverableSource({
      sessionId,
      sourceClientMessageId,
      inlineError: false,
      tapeStatus: "interrupted",
      waiveReason: "idle_timeout",
      record: {
        id: "tool-lossless-unsafe",
        role: "tool",
        text: "",
        ts: 2,
        _completed: false,
      },
    });
    const identity = turnRecoveryIdentity(sessionId, sourceClientMessageId);
    assert.deepEqual(
      await backend.admitUserTurn(admitInput({
        sessionId,
        clientMessageId: identity.clientMessageId,
        billingRequestId: `brq-${identity.clientMessageId}`,
        message: {
          id: identity.clientMessageId,
          role: "user",
          text: "automatic checkpoint",
          ts: 3,
        } as MessageLike & { id: string },
        recovery: {
          sourceClientMessageId,
          mode: "checkpoint",
          automatic: true,
          rootClientMessageId: sourceClientMessageId,
          attempt: 1,
          max: 10,
        },
      })),
      {
        kind: "recovery_conflict",
        reason: "automatic_checkpoint_unsafe",
      },
    );
  });

  maybe("Master recovery lease binds admission and commits only on the durable container receipt", async () => {
    const sessionId = "s-dd-master-recovery-lease";
    const sourceClientMessageId = "cm-dd-master-recovery-source";
    await seedRecoverableSource({ sessionId, sourceClientMessageId });
    const identity = turnRecoveryIdentity(sessionId, sourceClientMessageId);
    const jobId = randomUUID();
    await pool.query(
      `INSERT INTO turn_recovery_jobs (
         job_id,user_id,session_id,root_client_message_id,source_client_message_id,
         source_turn_key,error_code,recovery_mode,semantic_recovery_attempt,
         request_json,tape_sha256,status,lease_owner,lease_epoch,lease_until
       ) VALUES ($1,$2,$3,$4,$4,$5,'RUNNER_CRASHED','checkpoint',1,$6::jsonb,$7,
                 'leased','master-test',3,NOW()+INTERVAL '2 minutes')`,
      [
        jobId,
        UID.toString(),
        sessionId,
        sourceClientMessageId,
        "b".repeat(64),
        JSON.stringify({ clientMessageId: identity.clientMessageId }),
        "c".repeat(64),
      ],
    );
    const admitted = await backend.admitUserTurn(admitInput({
      sessionId,
      clientMessageId: identity.clientMessageId,
      billingRequestId: `brq-${identity.clientMessageId}`,
      message: {
        id: identity.clientMessageId,
        role: "user",
        text: "automatic checkpoint",
        ts: 3,
      } as MessageLike & { id: string },
      recovery: {
        sourceClientMessageId,
        mode: "checkpoint",
        automatic: true,
        rootClientMessageId: sourceClientMessageId,
        attempt: 1,
        max: 10,
      },
      recoveryJob: { jobId, leaseOwner: "master-test", leaseEpoch: 3 },
    }));
    assert.equal(admitted.kind, "admitted");
    if (admitted.kind !== "admitted") return;
    const bound = (
      await pool.query<{
        status: string;
        dispatch_id: string | null;
        dispatch_attempt_no: number | null;
      }>(
        `SELECT status,dispatch_id,dispatch_attempt_no FROM turn_recovery_jobs WHERE job_id=$1`,
        [jobId],
      )
    ).rows[0]!;
    assert.equal(bound.status, "leased");
    assert.equal(bound.dispatch_id, admitted.dispatch.dispatchId);
    assert.equal(bound.dispatch_attempt_no, admitted.dispatch.attemptNo);

    // Physical enqueue may have succeeded even when the Master loses the SQL
    // COMMIT acknowledgement. Its compensation must release only ownership,
    // never rotate the container's at-most-once dispatch identity.
    assert.equal(await releaseRecoveryPreReceipt(pool, {
      job: {
        jobId,
        leaseOwner: "master-test",
        leaseEpoch: 3,
        transportWaitAttempt: 0,
      },
      dispatchId: admitted.dispatch.dispatchId,
      dispatchOwner: admitted.dispatch.ownerId!,
      dispatchLeaseEpoch: admitted.dispatch.leaseEpoch,
    }), true);
    await pool.query(
      `UPDATE turn_recovery_jobs SET next_attempt_at=NOW() WHERE job_id=$1`,
      [jobId],
    );
    const [reclaimed] = await claimDueRecoveryJobs(pool, {
      userId: UID,
      ownerId: "master-after-send-unknown",
      leaseMs: 120_000,
      limit: 1,
    });
    assert.ok(reclaimed);
    const replayed = await backend.admitUserTurn(admitInput({
      sessionId,
      clientMessageId: identity.clientMessageId,
      billingRequestId: `brq-replayed-${identity.clientMessageId}`,
      dispatchId: randomUUID(),
      message: {
        id: identity.clientMessageId,
        role: "user",
        text: "automatic checkpoint",
        ts: 3,
      } as MessageLike & { id: string },
      recovery: {
        sourceClientMessageId,
        mode: "checkpoint",
        automatic: true,
        rootClientMessageId: sourceClientMessageId,
        attempt: 1,
        max: 10,
      },
      recoveryJob: {
        jobId,
        leaseOwner: reclaimed.leaseOwner,
        leaseEpoch: reclaimed.leaseEpoch,
      },
    }));
    assert.equal(replayed.kind, "admitted");
    if (replayed.kind !== "admitted") return;
    assert.equal(replayed.dispatch.dispatchId, admitted.dispatch.dispatchId);
    assert.equal(replayed.dispatch.attemptNo, admitted.dispatch.attemptNo);
    assert.ok(replayed.dispatch.leaseEpoch > admitted.dispatch.leaseEpoch);
    assert.equal(await markRecoveryContainerReceipt(pool, {
      dispatchId: replayed.dispatch.dispatchId,
      dispatchAttemptNo: replayed.dispatch.attemptNo,
      expectedDispatchLeaseEpoch: replayed.dispatch.leaseEpoch,
    }), true);
    const committed = (
      await pool.query<{ status: string; container_receipt_at: Date | null }>(
        `SELECT status,container_receipt_at FROM turn_recovery_jobs WHERE job_id=$1`,
        [jobId],
      )
    ).rows[0]!;
    assert.equal(committed.status, "forwarded");
    assert.ok(committed.container_receipt_at instanceof Date);
    assert.equal((await getDispatch(pool, replayed.dispatch.dispatchId))?.status, "accepted");
  });

  maybe("lossless tape waiver recovery rejects completed, missing, and non-recoverable waivers", async () => {
    const cases = [
      { suffix: "completed", tapeStatus: "completed" as const, waiveReason: "idle_timeout" as const },
      { suffix: "missing", tapeStatus: "interrupted" as const, waiveReason: null },
      { suffix: "turn-limit", tapeStatus: "interrupted" as const, waiveReason: "turn_limit" as const },
    ];
    for (const testCase of cases) {
      const sessionId = `s-dd-recovery-lossless-${testCase.suffix}`;
      const sourceClientMessageId = `cm-dd-recovery-lossless-${testCase.suffix}`;
      await seedRecoverableSource({
        sessionId,
        sourceClientMessageId,
        inlineError: false,
        tapeStatus: testCase.tapeStatus,
        waiveReason: testCase.waiveReason,
      });
      const identity = turnRecoveryIdentity(sessionId, sourceClientMessageId);
      assert.deepEqual(
        await backend.admitUserTurn(admitInput({
          sessionId,
          clientMessageId: identity.clientMessageId,
          billingRequestId: `brq-${identity.clientMessageId}`,
          message: {
            id: identity.clientMessageId,
            role: "user",
            text: "must not run",
            ts: 3,
          } as MessageLike & { id: string },
          recovery: {
            sourceClientMessageId,
            mode: "checkpoint",
            automatic: false,
          },
        })),
        {
          kind: "recovery_conflict",
          reason: "source_not_recoverable",
        },
        testCase.suffix,
      );
    }
  });

  maybe("recovery admission atomically persists lineage, deduplicates ACK loss, and accepts the next monotonic hop", async () => {
    const sessionId = "s-dd-recovery";
    const sourceClientMessageId = "cm-dd-recovery-source";
    await seedRecoverableSource({ sessionId, sourceClientMessageId });
    const identity = turnRecoveryIdentity(sessionId, sourceClientMessageId);
    const recovered = await backend.admitUserTurn(admitInput({
      sessionId,
      clientMessageId: identity.clientMessageId,
      billingRequestId: `brq-${identity.clientMessageId}`,
      message: {
        id: identity.clientMessageId,
        role: "user",
        text: "automatic checkpoint",
        ts: 3,
      } as MessageLike & { id: string },
      recovery: {
        sourceClientMessageId,
        mode: "checkpoint",
        automatic: true,
        rootClientMessageId: sourceClientMessageId,
        attempt: 1,
        max: 10,
      },
    }));
    assert.equal(recovered.kind, "admitted");
    const replayedAfterAckLoss = await backend.admitUserTurn(admitInput({
      sessionId,
      clientMessageId: identity.clientMessageId,
      billingRequestId: `brq-replay-${identity.clientMessageId}`,
      dispatchId: randomUUID(),
      message: {
        id: identity.clientMessageId,
        role: "user",
        text: "automatic checkpoint",
        ts: 3,
      } as MessageLike & { id: string },
      recovery: {
        sourceClientMessageId,
        mode: "checkpoint",
        automatic: true,
        rootClientMessageId: sourceClientMessageId,
        attempt: 1,
        max: 10,
      },
    }));
    assert.ok(
      replayedAfterAckLoss.kind === "already_owned" ||
      replayedAfterAckLoss.kind === "in_flight",
      `recovery ACK-loss replay must retain the existing dispatch, got ${replayedAfterAckLoss.kind}`,
    );
    const stored = await backend.getClientSession(sessionId, CUSER);
    const recoveryRow = (stored?.messages as MessageLike[] | undefined)?.find(
      (message) => message.id === identity.clientMessageId,
    );
    assert.equal(recoveryRow?._recoveryOfClientMessageId, sourceClientMessageId);
    assert.equal(recoveryRow?._recoveryMode, "checkpoint");
    assert.equal(recoveryRow?._automaticRecovery, true);

    await casToTerminal(pool, {
      dispatchId: (recovered as { dispatch: { dispatchId: string } }).dispatch.dispatchId,
      outcome: "executed_error",
      failureCode: "model_authority_unavailable",
      clientNotified: true,
    });
    await backend.appendServerAuthoredMessage(sessionId, CUSER, {
      id: `err-${identity.clientMessageId}`,
      role: "assistant",
      text: "temporary upstream failure",
      ts: 4,
      _source: "server",
      _clientMessageId: identity.clientMessageId,
      _errorCode: "model_authority_unavailable",
    });
    const secondTapeId = sha256(`recoverable-tape\0${sessionId}\0${identity.clientMessageId}`);
    const secondTerminal = Buffer.from(JSON.stringify({
      id: `tape-error-${identity.clientMessageId}`,
      role: "assistant",
      text: "temporary control-plane failure",
      ts: 4,
      _clientMessageId: identity.clientMessageId,
      _errorCode: "model_authority_unavailable",
    }));
    await pool.query(
      `INSERT INTO client_session_turn_tapes
         (session_id,user_id,tape_id,agent_id,turn_index,status,turn_key,tape_sha256,
          total_bytes,part_count,created_at,finalized_at,client_message_id)
       VALUES ($1,$2,$3,'main',2,'crashed',$4,$5,$7,1,1,1,$6)`,
      [
        sessionId,
        CUSER,
        secondTapeId,
        sha256(`recoverable-turn\0${sessionId}\0${identity.clientMessageId}`),
        sha256(secondTapeId),
        identity.clientMessageId,
        secondTerminal.length,
      ],
    );
    await pool.query(
      `INSERT INTO client_session_turn_tape_records
         (session_id,user_id,tape_id,msg_id,ordinal,role,ts,content_sha256,payload)
       VALUES ($1,$2,$3,$4,0,'assistant',4,$5,$6)`,
      [
        sessionId,
        CUSER,
        secondTapeId,
        `tape-error-${identity.clientMessageId}`,
        sha256(secondTerminal),
        secondTerminal,
      ],
    );
    const secondIdentity = turnRecoveryAttemptIdentity(sessionId, sourceClientMessageId, 2);
    const second = await backend.admitUserTurn(admitInput({
      sessionId,
      clientMessageId: secondIdentity.clientMessageId,
      billingRequestId: `brq-${secondIdentity.clientMessageId}`,
      message: {
        id: secondIdentity.clientMessageId,
        role: "user",
        text: "must not run",
        ts: 5,
      } as MessageLike & { id: string },
      recovery: {
        sourceClientMessageId: identity.clientMessageId,
        mode: "replay",
        automatic: true,
        rootClientMessageId: sourceClientMessageId,
        attempt: 2,
        max: 10,
      },
    }));
    assert.equal(second.kind, "admitted");
  });

  maybe("newer ordinary user and recovery serialize under one session-row lock", async () => {
    const sessionId = "s-dd-recovery-race";
    const sourceClientMessageId = "cm-dd-recovery-race-source";
    await seedRecoverableSource({ sessionId, sourceClientMessageId });
    const recoveryIdentity = turnRecoveryIdentity(sessionId, sourceClientMessageId);
    const [ordinary, recovery] = await Promise.all([
      backend.admitUserTurn(admitInput({
        sessionId,
        clientMessageId: "cm-dd-recovery-race-newer",
        billingRequestId: "brq-cm-dd-recovery-race-newer",
        message: {
          id: "cm-dd-recovery-race-newer",
          role: "user",
          text: "new user intent",
          ts: 4,
        } as MessageLike & { id: string },
      })),
      backend.admitUserTurn(admitInput({
        sessionId,
        clientMessageId: recoveryIdentity.clientMessageId,
        billingRequestId: `brq-${recoveryIdentity.clientMessageId}`,
        message: {
          id: recoveryIdentity.clientMessageId,
          role: "user",
          text: "automatic checkpoint",
          ts: 3,
        } as MessageLike & { id: string },
        recovery: {
          sourceClientMessageId,
          mode: "checkpoint",
          automatic: true,
          rootClientMessageId: sourceClientMessageId,
          attempt: 1,
          max: 10,
        },
      })),
    ]);
    assert.equal(ordinary.kind, "admitted");
    assert.ok(
      recovery.kind === "admitted" || recovery.kind === "recovery_conflict",
      `unexpected recovery outcome: ${recovery.kind}`,
    );
    const stored = await backend.getClientSession(sessionId, CUSER);
    const userIds = (stored!.messages as MessageLike[])
      .filter((message) => message.role === "user")
      .map((message) => message.id);
    assert.deepEqual(
      userIds,
      recovery.kind === "admitted"
        ? [sourceClientMessageId, recoveryIdentity.clientMessageId, "cm-dd-recovery-race-newer"]
        : [sourceClientMessageId, "cm-dd-recovery-race-newer"],
    );
  });

  maybe("checkpoint continuation admits uncertain durable actions and never replays them", async () => {
    // INC-20260920-OFFICIAL-CC-FALSE-SERVICE-RESTART (2116af09f): a tape with an
    // unfinished tool is no longer checkpointed automatically; the user's own
    // 「从断点继续」 still is. A finished tool before a model-plane error
    // (OCV5-317) and a tape without tool rows stay automatic.
    const cases: Array<{ suffix: string; manualOnly: boolean; record: MessageLike }> = [
      {
        suffix: "incomplete-tool",
        manualOnly: true,
        record: {
          id: "tool-incomplete",
          role: "tool",
          text: "",
          ts: 2,
          _completed: false,
        },
      },
      {
        // Commercial fence (f867b11d2): a completed tool whose own result object
        // says its outcome is unknown is not settled evidence either.
        suffix: "unknown-outcome",
        manualOnly: true,
        record: {
          id: "tool-unknown",
          role: "tool",
          text: "",
          ts: 2,
          _completed: true,
          outputJson: { outcome: "unknown" },
        },
      },
      {
        suffix: "permission",
        manualOnly: false,
        record: {
          id: "permission-pending",
          role: "permission",
          text: "",
          ts: 2,
          _resolved: false,
        },
      },
      {
        suffix: "runtime-incomplete",
        manualOnly: false,
        record: {
          id: "runtime-incomplete",
          role: "runtime-event",
          text: "",
          ts: 2,
          _runtimeEvent: { type: "tool_progress", outcome: "incomplete" },
        },
      },
    ];
    for (const testCase of cases) {
      const sessionId = `s-dd-recovery-uncertain-${testCase.suffix}`;
      const sourceClientMessageId = `cm-dd-recovery-uncertain-${testCase.suffix}`;
      await seedRecoverableSource({
        sessionId,
        sourceClientMessageId,
        inlineError: false,
        tapeStatus: "completed",
        records: [
          testCase.record,
          {
            id: `terminal-${testCase.suffix}`,
            role: "assistant",
            text: "temporary upstream failure",
            ts: 3,
            _clientMessageId: sourceClientMessageId,
            _errorCode: "upstream_failed",
          },
        ],
      });
      const identity = turnRecoveryIdentity(sessionId, sourceClientMessageId);
      const admit = (automatic: boolean) => backend.admitUserTurn(admitInput({
        sessionId,
        clientMessageId: identity.clientMessageId,
        billingRequestId: `brq-${identity.clientMessageId}`,
        message: {
          id: identity.clientMessageId,
          role: "user",
          text: "checkpoint — verify state before any write",
          ts: 3,
        } as MessageLike & { id: string },
        recovery: automatic
          ? {
              sourceClientMessageId,
              mode: "checkpoint",
              automatic: true,
              rootClientMessageId: sourceClientMessageId,
              attempt: 1,
              max: 10,
            }
          : { sourceClientMessageId, mode: "checkpoint", automatic: false },
      }));
      if (testCase.manualOnly) {
        assert.deepEqual(await admit(true), {
          kind: "recovery_conflict",
          reason: "automatic_checkpoint_unsafe",
        }, testCase.suffix);
        const declined = await pool.query(
          "SELECT 1 FROM turn_dispatches WHERE user_id=$1 AND session_id=$2 AND client_message_id=$3",
          [UID, sessionId, identity.clientMessageId],
        );
        assert.equal(declined.rowCount, 0, testCase.suffix);
      }
      const recovered = await admit(!testCase.manualOnly);
      assert.equal(recovered.kind, "admitted", testCase.suffix);
      const stored = await backend.getClientSession(sessionId, CUSER);
      assert.equal(
        (stored!.messages as MessageLike[]).some((message) =>
          message.id === identity.clientMessageId &&
          message._recoveryMode === "checkpoint" &&
          (message._automaticRecovery === true) === !testCase.manualOnly),
        true,
        testCase.suffix,
      );
      const dispatch = await pool.query(
        "SELECT 1 FROM turn_dispatches WHERE user_id=$1 AND session_id=$2 AND client_message_id=$3",
        [UID, sessionId, identity.clientMessageId],
      );
      assert.equal(dispatch.rowCount, 1, testCase.suffix);
    }
  });

  maybe("completed tape without a terminal recoverable record remains non-recoverable", async () => {
    const sessionId = "s-dd-recovery-completed-clean";
    const sourceClientMessageId = "cm-dd-recovery-completed-clean-source";
    await seedRecoverableSource({
      sessionId,
      sourceClientMessageId,
      tapeStatus: "completed",
      inlineError: false,
    });
    const identity = turnRecoveryIdentity(sessionId, sourceClientMessageId);
    assert.deepEqual(await backend.admitUserTurn(admitInput({
      sessionId,
      clientMessageId: identity.clientMessageId,
      billingRequestId: `brq-${identity.clientMessageId}`,
      message: {
        id: identity.clientMessageId,
        role: "user",
        text: "must not run",
        ts: 3,
      } as MessageLike & { id: string },
      recovery: {
        sourceClientMessageId,
        mode: "checkpoint",
        automatic: true,
        rootClientMessageId: sourceClientMessageId,
        attempt: 1,
        max: 10,
      },
    })), {
      kind: "recovery_conflict",
      reason: "source_not_recoverable",
    });
  });

  maybe("completed tape with terminal recoverable error accepts manual checkpoint continuation", async () => {
    const sessionId = "s-dd-recovery-completed-error";
    const sourceClientMessageId = "cm-dd-recovery-completed-error-source";
    await seedRecoverableSource({
      sessionId,
      sourceClientMessageId,
      inlineError: false,
      tapeStatus: "completed",
      records: [
        {
          id: "thinking-completed-error",
          role: "thinking",
          text: "deployment started",
          ts: 2,
          _clientMessageId: sourceClientMessageId,
        },
        {
          id: "terminal-completed-error",
          role: "assistant",
          text: "temporary upstream failure",
          ts: 3,
          _clientMessageId: sourceClientMessageId,
          _errorCode: "upstream_failed",
        },
      ],
    });
    const identity = turnRecoveryIdentity(sessionId, sourceClientMessageId);
    const recovered = await backend.admitUserTurn(admitInput({
      sessionId,
      clientMessageId: identity.clientMessageId,
      billingRequestId: `brq-${identity.clientMessageId}`,
      message: {
        id: identity.clientMessageId,
        role: "user",
        text: "checkpoint continuation",
        ts: 4,
      } as MessageLike & { id: string },
      recovery: {
        sourceClientMessageId,
        mode: "checkpoint",
        automatic: false,
      },
    }));
    assert.equal(recovered.kind, "admitted");
  });

  maybe("completed recoverable tape never authorizes replay of the original write request", async () => {
    const sessionId = "s-dd-recovery-completed-replay";
    const sourceClientMessageId = "cm-dd-recovery-completed-replay-source";
    await seedRecoverableSource({
      sessionId,
      sourceClientMessageId,
      inlineError: false,
      tapeStatus: "completed",
      records: [{
        id: "terminal-completed-replay",
        role: "assistant",
        text: "temporary upstream failure",
        ts: 2,
        _clientMessageId: sourceClientMessageId,
        _errorCode: "upstream_failed",
      }],
    });
    const identity = turnRecoveryIdentity(sessionId, sourceClientMessageId);
    assert.deepEqual(await backend.admitUserTurn(admitInput({
      sessionId,
      clientMessageId: identity.clientMessageId,
      billingRequestId: `brq-${identity.clientMessageId}`,
      message: {
        id: identity.clientMessageId,
        role: "user",
        text: "original external write",
        ts: 3,
      } as MessageLike & { id: string },
      recovery: {
        sourceClientMessageId,
        mode: "replay",
        automatic: true,
        rootClientMessageId: sourceClientMessageId,
        attempt: 1,
        max: 10,
      },
    })), {
      kind: "recovery_conflict",
      reason: "completed_replay_forbidden",
    });
  });

  for (const spent of [4, 5]) {
    maybe(`OCV5-1215 durable recovery shares gateway budget after ${spent} retries`, async () => {
      const sessionId = `s-retry-budget-${spent}`;
      const root = `cm-retry-budget-${spent}`;
      const admission = await backend.admitUserTurn(admitInput({
        sessionId, clientMessageId: root, billingRequestId: `brq-${root}`,
        message: {
          id: root, role: "user", text: "resume", ts: 1,
          _routing: { model: "gpt-5.6-sol", effortLevel: null, teamMode: false },
        } as MessageLike & { id: string },
      }));
      assert.equal(admission.kind, "admitted");
      await stageAndFinalize(CUSER, buildTape({
        sessionId, agentId: "main", turnIndex: 1, status: "crashed",
        turnKey: String(spent).repeat(64), clientMessageId: root,
        text: "temporary upstream failure", errorCode: "rate_limited",
        createdAt: 1_783_950_200_000, usage: { inputTokens: 0, outputTokens: 0 },
        runtimeEvents: [{
          ordinal: 1, observedAt: 1_783_950_200_001, source: "gateway",
          payload: { type: "retry_status", code: "TRANSIENT_RETRY", rootClientMessageId: root, attempt: spent, max: 10 },
        }],
      }));
      const jobs = await pool.query(
        "SELECT semantic_recovery_attempt FROM turn_recovery_jobs WHERE user_id=$1 AND session_id=$2",
        [UID, sessionId],
      );
      assert.deepEqual(jobs.rows.map(row => row.semantic_recovery_attempt), spent === 4 ? [5] : []);
    });
  }

  maybe("finalize schedules completed-error checkpoint despite uncertain Bash outcome", async () => {
    const sessionId = "s-dd-recovery-completed-auto";
    const sourceClientMessageId = "cm-dd-recovery-completed-auto-source";
    const sourceAdmission = await backend.admitUserTurn(admitInput({
      sessionId,
      clientMessageId: sourceClientMessageId,
      billingRequestId: `brq-${sourceClientMessageId}`,
      message: {
        id: sourceClientMessageId,
        role: "user",
        text: "deploy",
        ts: 1,
        _routing: { model: "gpt-5.6-sol", effortLevel: null, teamMode: false },
      } as MessageLike & { id: string },
    }));
    assert.equal(sourceAdmission.kind, "admitted");
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 1,
      status: "completed",
      turnKey: "c".repeat(64),
      clientMessageId: sourceClientMessageId,
      text: "temporary upstream failure",
      thinkingText: "deployment started",
      tools: [{
        blockId: "deploy-uncertain",
        toolName: "Bash",
        inputJson: { command: "deploy.sh --release current" },
        output: "",
        completed: false,
      }],
      errorCode: "upstream_failed",
      createdAt: 1_783_950_100_000,
      usage: { inputTokens: 1, outputTokens: 1 },
    });
    assert.ok(sourceAdmission.kind === "admitted");
    const dispatch = { dispatchId: sourceAdmission.dispatch.dispatchId,
      attemptNo: sourceAdmission.dispatch.attemptNo };
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(CUSER, part.request, part.bytes, dispatch);
    }
    const finalize = { ...tape.finalize, ...dispatch };
    await backend.finalizeLosslessTurnTape(CUSER, {
      ...finalize,
      settlement: { billingAnchorId: `srv-${sessionId}-main-t1`, engineBillings: [],
        text: "temporary upstream failure", ts: 1_783_950_100_000, errorCode: "upstream_failed" },
    }, { materialize: false });
    for (const snapshot of [
      await backend.getClientSession(sessionId, CUSER, { view: "timeline" }),
      await backend.getClientSessionPartial(sessionId, CUSER, 0, { view: "timeline" }),
    ]) {
      assert.deepEqual(snapshot?.automaticRecoveries, []);
      const source = (snapshot?.messages as MessageLike[]).find((row) =>
        row._clientMessageId === sourceClientMessageId && row._errorCode);
      assert.equal(source?._automaticRecoveryDecisionPending, true,
        "INC-20261019-RECOVERABLE-ERROR-RED-CARD: visible phase A cannot decide recovery before materialization");
    }
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM turn_recovery_jobs
      WHERE user_id=$1 AND session_id=$2`, [UID, sessionId])).rows[0].n, 0);
    await backend.finalizeLosslessTurnTape(CUSER, finalize);
    const jobs = await pool.query<{
      recovery_mode: string;
      error_code: string;
      semantic_recovery_attempt: number;
      request_json: Record<string, unknown>;
      next_attempt_at: Date;
    }>(
      `SELECT recovery_mode,error_code,semantic_recovery_attempt,request_json,next_attempt_at
         FROM turn_recovery_jobs
        WHERE user_id=$1 AND session_id=$2 AND source_client_message_id=$3`,
      [UID, sessionId, sourceClientMessageId],
    );
    assert.equal(jobs.rowCount, 1);
    assert.equal(jobs.rows[0]!.recovery_mode, "checkpoint");
    assert.equal(jobs.rows[0]!.error_code, "upstream_failed");
    assert.equal(jobs.rows[0]!.semantic_recovery_attempt, 1);
    const request = jobs.rows[0]!.request_json as {
      content?: { text?: string; recovery?: { mode?: string } };
    };
    assert.equal(request.content?.recovery?.mode, "checkpoint");
    assert.match(request.content?.text ?? "", /先查询其当前可观察状态/);
    assert.doesNotMatch(request.content?.text ?? "", /deploy\.sh/);
    // INC-20261019-RECOVERABLE-ERROR-RED-CARD: a cold browser reads recovery
    // authority in the same timeline snapshot, before the child is admitted.
    const retryAt = jobs.rows[0]!.next_attempt_at.getTime();
    assert.ok(retryAt > Date.now() + 20_000 && retryAt <= Date.now() + 30_000);
    const expected = [{
      sourceClientMessageId, rootClientMessageId: sourceClientMessageId,
      clientMessageId: jobs.rows[0]!.request_json.clientMessageId,
      errorCode: "upstream_failed", mode: "checkpoint", attempt: 1,
      retryStatus: automaticRetryStatus("scheduled", 1, 5, retryAt),
    }];
    const full = await backend.getClientSession(sessionId, CUSER, { view: "timeline" });
    assert.ok((full?.messages as MessageLike[]).some((row) =>
      row._clientMessageId === sourceClientMessageId && row._automaticRecoveryDecisionPending === false));
    assert.deepEqual(full?.automaticRecoveries, expected,
      "INC-20261019-RECOVERABLE-ERROR-RED-CARD: timeline returns the exact active recovery without request payload");
    assert.deepEqual((await backend.getClientSessionPartial(sessionId, CUSER, 0,
      { view: "timeline" }))?.automaticRecoveries, expected);
    assert.equal((await backend.getClientSession(sessionId, CUSER))?.automaticRecoveries, undefined,
      "non-snapshot legacy read cannot claim negative recovery authority");
    assert.equal(await backend.getClientSession(sessionId, "c:999999", { view: "timeline" }), null);
    for (const status of ["leased", "sent", "forwarded", "paused", "cancelled", "completed", "manual_reconcile"]) {
      await pool.query(`UPDATE turn_recovery_jobs SET status=$4
        WHERE user_id=$1 AND session_id=$2 AND source_client_message_id=$3`,
        [UID, sessionId, sourceClientMessageId, status]);
      const snapshot = await backend.getClientSessionPartial(sessionId, CUSER, 0, { view: "timeline" });
      assert.deepEqual(snapshot?.automaticRecoveries,
        ["leased", "sent", "forwarded"].includes(status)
          ? expected.map((entry) => ({ ...entry, retryStatus: automaticRetryStatus(status === "forwarded" ? "running" : "scheduled", 1, 5) }))
          : [], status);
      assert.ok((snapshot?.messages as MessageLike[]).some((row) => row._clientMessageId === sourceClientMessageId && row._errorCode),
        "the source terminal stays immutable while the recovery job changes");
    }
  });

  // OCV5-317 (#b6df9aee): the live Box Claude tape — Bash and Skill finished,
  // then the next model call failed with ENGINE_ERROR. Finalize must schedule
  // the automatic checkpoint instead of leaving a manual 「从断点继续」 card.
  maybe("OCV5-317 finalize schedules a checkpoint after settled Bash/Skill and a model-plane error", async () => {
    const sessionId = "s-ocv5-317-finalize";
    const sourceClientMessageId = "cm-ocv5-317-finalize-source";
    const sourceAdmission = await backend.admitUserTurn(admitInput({
      sessionId,
      clientMessageId: sourceClientMessageId,
      billingRequestId: `brq-${sourceClientMessageId}`,
      message: {
        id: sourceClientMessageId,
        role: "user",
        text: "refactor the sidebar",
        ts: 1,
        _routing: { model: "box-api-claude-opus-5-5", effortLevel: null, teamMode: false },
      } as MessageLike & { id: string },
    }));
    assert.equal(sourceAdmission.kind, "admitted");
    await stageAndFinalize(CUSER, buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 1,
      status: "completed",
      turnKey: "7".repeat(64),
      clientMessageId: sourceClientMessageId,
      text: "API Error: 409",
      tools: [{
        blockId: "toolu_ocv5_317_bash",
        toolName: "Bash",
        inputJson: { command: "git status --short" },
        output: "M a.ts",
        completed: true,
      }, {
        blockId: "toolu_ocv5_317_skill",
        toolName: "Skill",
        inputJson: { skill: "v5-selfhost-shared-worktree-deploy-discipline" },
        output: "Launching skill: v5-selfhost-shared-worktree-deploy-discipline",
        completed: true,
      }],
      errorCode: "ENGINE_ERROR",
      createdAt: 1_783_950_150_000,
      usage: { inputTokens: 6, outputTokens: 872 },
    }));
    const jobs = await pool.query<{ recovery_mode: string; semantic_recovery_attempt: number; request_json: Record<string, unknown>; next_attempt_at: Date }>(
      `SELECT recovery_mode,semantic_recovery_attempt,request_json,next_attempt_at
         FROM turn_recovery_jobs
        WHERE user_id=$1 AND session_id=$2 AND source_client_message_id=$3`,
      [UID, sessionId, sourceClientMessageId],
    );
    assert.equal(jobs.rowCount, 1);
    assert.equal(jobs.rows[0]!.recovery_mode, "checkpoint");
    assert.equal(jobs.rows[0]!.semantic_recovery_attempt, 1);
    assert.ok(Value.Check(InboundMessage, jobs.rows[0]!.request_json),
      "presentation metadata must not invalidate the strict recovery admission envelope");
    const recovery = (jobs.rows[0]!.request_json.content as { recovery: Record<string, unknown> }).recovery;
    assert.equal(recovery.max, 10);
    assert.equal(recovery.retryLimit, undefined);
    const snapshot = await backend.getClientSession(sessionId, CUSER, { view: "timeline" });
    assert.deepEqual(snapshot?.automaticRecoveries?.[0]?.retryStatus, automaticRetryStatus("scheduled", 1, 3, jobs.rows[0]!.next_attempt_at.getTime()),
      "actual settled-tools retry budget is 3 while legacy max remains 10");
  });

  // OCV5-321 (#611729fb): same settled Box tape, but the live stream for the
  // source message still holds tool_use + tool_result frames when finalize
  // decides. Those leftovers must pair by id instead of reading as open tools.
  maybe("OCV5-321 settled-tools checkpoint survives leftover live tool frames", async () => {
    const sessionId = "s-ocv5-321-leftover";
    const sourceClientMessageId = "cm-ocv5-321-leftover-source";
    const sessionKey = `agent:main:webchat:dm:${sessionId}`;
    const sourceAdmission = await backend.admitUserTurn(admitInput({
      sessionId,
      clientMessageId: sourceClientMessageId,
      billingRequestId: `brq-${sourceClientMessageId}`,
      message: {
        id: sourceClientMessageId,
        role: "user",
        text: "add the tests",
        ts: 1,
        _routing: { model: "box-api-claude-opus-5-5", effortLevel: null, teamMode: false },
      } as MessageLike & { id: string },
    }));
    assert.equal(sourceAdmission.kind, "admitted");
    await pool.query(
      `INSERT INTO client_session_live_streams
         (stream_key,session_id,user_id,client_message_id,source,projection_source,terminal_status)
       VALUES ($1,$2,$3,$4,'gateway','live','interrupted')`,
      [`legacy:621:${sessionKey}`, sessionId, CUSER, sourceClientMessageId],
    );
    const frames = [
      [{ kind: "tool_use", blockId: "toolu_ocv5_321_read", toolName: "Read", partial: true }],
      [{ kind: "tool_use", blockId: "toolu_ocv5_321_read", toolName: "Read", inputJson: { file_path: "a.ts" } }],
      [{ kind: "tool_result", blockId: "toolu_ocv5_321_read:result",
        toolUseBlockId: "toolu_ocv5_321_read", toolName: "Read", isError: false, output: "x" }],
      [{ kind: "text", text: "Quick update: both changes are written." },
        { kind: "tool_use", blockId: "toolu_ocv5_321_bash", toolName: "Bash", inputJson: { command: "ls" } }],
      [{ kind: "tool_result", blockId: "toolu_ocv5_321_bash:result",
        toolUseBlockId: "toolu_ocv5_321_bash", toolName: "Bash", isError: false, output: "a.ts" }],
    ];
    for (const [index, blocks] of frames.entries()) {
      const payload = Buffer.from(JSON.stringify({
        type: "outbound.message",
        clientMessageId: sourceClientMessageId,
        blocks,
      }));
      await pool.query(
        `INSERT INTO client_session_live_frames
           (stream_key,source,agent_container_id,session_key,frame_seq,payload,payload_sha256)
         VALUES ($1,'gateway',621,$2,$3,$4,$5)`,
        [`legacy:621:${sessionKey}`, sessionKey, index + 1, payload, sha256(payload)],
      );
    }
    await stageAndFinalize(CUSER, buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 1,
      status: "completed",
      turnKey: "6".repeat(64),
      clientMessageId: sourceClientMessageId,
      text: "API Error: 409",
      tools: [{
        blockId: "toolu_ocv5_321_read",
        toolName: "Read",
        inputJson: { file_path: "a.ts" },
        output: "x",
        completed: true,
      }, {
        blockId: "toolu_ocv5_321_bash",
        toolName: "Bash",
        inputJson: { command: "ls" },
        output: "a.ts",
        completed: true,
      }],
      errorCode: "ENGINE_ERROR",
      createdAt: 1_783_950_160_000,
      usage: { inputTokens: 6, outputTokens: 872 },
    }));
    const jobs = await pool.query<{ recovery_mode: string }>(
      `SELECT recovery_mode FROM turn_recovery_jobs
        WHERE user_id=$1 AND session_id=$2 AND source_client_message_id=$3`,
      [UID, sessionId, sourceClientMessageId],
    );
    assert.equal(jobs.rowCount, 1);
    assert.equal(jobs.rows[0]!.recovery_mode, "checkpoint");
  });

  // OCV5-322 (#7da201bd): every automatic 「从断点继续」 failed within a second
  // with the same Box 409; the only record was Claude Code's own "API Error"
  // row. Such an empty repeat gets the short budget, not ten attempts.
  for (const [attempt, scheduled] of [[2, true], [3, false]] as const) {
    maybe(`OCV5-322 empty automatic recovery attempt ${attempt} ${scheduled ? "retries" : "stops"}`, async () => {
      const sessionId = `s-ocv5-322-empty-${attempt}`;
      const root = `cm-ocv5-322-root-${attempt}`;
      const sourceClientMessageId = turnRecoveryAttemptIdentity(sessionId, root, attempt).clientMessageId;
      const admission = await backend.admitUserTurn(admitInput({
        sessionId,
        clientMessageId: sourceClientMessageId,
        billingRequestId: `brq-${sourceClientMessageId}`,
        message: {
          id: sourceClientMessageId,
          role: "user",
          text: "继续完成刚才因临时异常中断的任务。",
          ts: 1,
          _routing: { model: "box-api-claude-opus-5-5", effortLevel: null, teamMode: false },
          _automaticRecovery: true,
          _automaticRecoveryAttempt: attempt,
          _automaticRecoveryRootClientMessageId: root,
          _recoveryOfClientMessageId: root,
        } as MessageLike & { id: string },
      }));
      assert.equal(admission.kind, "admitted");
      await stageAndFinalize(CUSER, buildTape({
        sessionId,
        agentId: "main",
        turnIndex: 1,
        status: "completed",
        turnKey: (attempt === 2 ? "8" : "9").repeat(64),
        clientMessageId: sourceClientMessageId,
        text: "API Error: 409 {\"error\":{\"code\":\"BOX_TOOL_RESULT_REQUIRES_LIVE_INVOCATION\"}}",
        errorCode: "ENGINE_ERROR",
        createdAt: 1_783_950_170_000 + attempt,
        usage: { inputTokens: 0, outputTokens: 0 },
        // the CLI's own result event, as on the live tape
        runtimeEvents: [{
          ordinal: 1,
          observedAt: 1_783_950_170_100,
          source: "ccb",
          payload: { type: "result", is_error: true, num_turns: 1 },
        }],
      }));
      const jobs = await pool.query<{ semantic_recovery_attempt: number }>(
        `SELECT semantic_recovery_attempt FROM turn_recovery_jobs
          WHERE user_id=$1 AND session_id=$2`,
        [UID, sessionId],
      );
      assert.deepEqual(jobs.rows.map((row) => row.semantic_recovery_attempt),
        scheduled ? [attempt + 1] : []);
    });
  }

  maybe("silent liveness recovery resets native state once, then pauses the durable lineage", async () => {
    const sessionId = "s-dd-recovery-silent-streak";
    const sourceClientMessageId = "cm-dd-recovery-silent-source";
    const sourceAdmission = await backend.admitUserTurn(admitInput({
      sessionId,
      clientMessageId: sourceClientMessageId,
      billingRequestId: `brq-${sourceClientMessageId}`,
      message: {
        id: sourceClientMessageId,
        role: "user",
        text: "fix it",
        ts: 1,
        _routing: { model: "grok-build", effortLevel: null, teamMode: false },
      } as MessageLike & { id: string },
    }));
    assert.equal(sourceAdmission.kind, "admitted");
    await stageAndFinalize(CUSER, buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 1,
      status: "interrupted",
      turnKey: "e".repeat(64),
      clientMessageId: sourceClientMessageId,
      text: "任务约 15 分钟无输出",
      errorCode: "LIVENESS_TIMEOUT",
      waiveReason: "idle_timeout",
      createdAt: 1_783_950_200_000,
      usage: { inputTokens: 0, outputTokens: 0 },
      runtimeEvents: [{
        ordinal: 0,
        observedAt: 1_783_950_200_001,
        source: "gateway",
        payload: { type: "turn_started", status: "working" },
      }],
    }));

    const early = await claimDueRecoveryJobs(pool, {
      userId: UID, ownerId: "master-before-retry", leaseMs: 120_000, limit: 20,
    });
    assert.ok(!early.some((candidate) => candidate.sessionId === sessionId));
    await pool.query("UPDATE turn_recovery_jobs SET next_attempt_at=NOW() WHERE session_id=$1 AND user_id=$2", [sessionId, UID]);
    const claimed = await claimDueRecoveryJobs(pool, {
      userId: UID,
      ownerId: "master-silent-test",
      leaseMs: 120_000,
      limit: 20,
    });
    const job = claimed.find((candidate) =>
      candidate.sessionId === sessionId &&
      candidate.sourceClientMessageId === sourceClientMessageId
    );
    assert.ok(job);
    const request = job.request as {
      content: {
        text: string;
        recovery: {
          sourceClientMessageId: string;
          mode: "checkpoint" | "replay";
          automatic: true;
          rootClientMessageId: string;
          attempt: number;
          max: 10;
          resetNativeSession?: true;
        };
      };
      clientMessageId: string;
    };
    assert.equal(request.content.recovery.resetNativeSession, true);
    const recoveryAdmission = await backend.admitUserTurn(admitInput({
      sessionId,
      clientMessageId: request.clientMessageId,
      billingRequestId: `brq-${request.clientMessageId}`,
      message: {
        id: request.clientMessageId,
        role: "user",
        text: request.content.text,
        ts: 2,
        _routing: { model: "grok-build", effortLevel: null, teamMode: false },
        _automaticRecovery: true,
        _automaticRecoveryRootClientMessageId: sourceClientMessageId,
        _automaticRecoveryAttempt: 1,
        _automaticRecoveryMax: 10,
        _recoveryOfClientMessageId: sourceClientMessageId,
      } as MessageLike & { id: string },
      recovery: request.content.recovery,
      recoveryJob: { jobId: job.jobId, leaseOwner: job.leaseOwner, leaseEpoch: job.leaseEpoch },
    }));
    assert.equal(recoveryAdmission.kind, "admitted");
    if (recoveryAdmission.kind !== "admitted") return;
    assert.equal(await markRecoveryContainerReceipt(pool, {
      dispatchId: recoveryAdmission.dispatch.dispatchId,
      dispatchAttemptNo: recoveryAdmission.dispatch.attemptNo,
      expectedDispatchLeaseEpoch: recoveryAdmission.dispatch.leaseEpoch,
    }), true);

    await stageAndFinalize(CUSER, buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 2,
      status: "interrupted",
      turnKey: "f".repeat(64),
      clientMessageId: request.clientMessageId,
      text: "任务约 15 分钟无输出",
      errorCode: "LIVENESS_TIMEOUT",
      waiveReason: "idle_timeout",
      createdAt: 1_783_950_300_000,
      usage: { inputTokens: 0, outputTokens: 0 },
      runtimeEvents: [{
        ordinal: 0,
        observedAt: 1_783_950_300_001,
        source: "gateway",
        payload: { type: "turn_started", status: "working" },
      }],
    }));
    const lineage = await pool.query<{
      semantic_recovery_attempt: number;
      status: string;
      pause_reason: string | null;
    }>(
      `SELECT semantic_recovery_attempt,status,pause_reason
         FROM turn_recovery_jobs
        WHERE user_id=$1 AND session_id=$2 AND root_client_message_id=$3
        ORDER BY semantic_recovery_attempt`,
      [UID.toString(), sessionId, sourceClientMessageId],
    );
    assert.deepEqual(lineage.rows, [{
      semantic_recovery_attempt: 1,
      status: "paused",
      pause_reason: "automatic_silent_no_progress",
    }]);
  });

  maybe("OCV5-1345: M4 thinking-only failure pauses after one real checkpoint and keeps a single terminal card", async () => {
    const sessionId = "s-m4-recovery-1345";
    const root = "cm-m4-1345-source";
    const message = (id: string, text: string) => ({
      id, role: "user", text, ts: Date.now(), _routing: { model: "MiniMax-M4", teamMode: false },
    } as MessageLike & { id: string });
    const original = await backend.admitUserTurn(admitInput({
      sessionId, clientMessageId: root, billingRequestId: "brq-" + root, message: message(root, "continue"),
    }));
    assert.equal(original.kind, "admitted");
    const fail = (index: number, id: string) => stageAndFinalize(CUSER, buildTape({
      sessionId, agentId: "main", turnIndex: index, turnKey: sha256(`m4-${index}`),
      clientMessageId: id, status: "crashed", text: "Execution error", errorCode: "ENGINE_ERROR",
      thinkingText: "partial reasoning", createdAt: 1_783_950_300_000 + index,
      usage: { inputTokens: 352, cacheReadTokens: 426880, outputTokens: 0 },
      ...(index === 1 ? { tools: [{ blockId: "m4-read", toolName: "Read",
        inputJson: { file_path: "example" }, output: "ok", completed: true }] } : {}),
    }));
    await fail(1, root);
    await pool.query("UPDATE turn_recovery_jobs SET next_attempt_at=NOW() WHERE session_id=$1 AND user_id=$2", [sessionId, UID]);
    const job = (await claimDueRecoveryJobs(pool, {
      userId: UID, ownerId: "master-m4", leaseMs: 120_000, limit: 20,
    })).find(j => j.sessionId === sessionId);
    assert.ok(job);
    const req = job.request as { clientMessageId: string; content: {
      text: string; recovery: NonNullable<Parameters<typeof backend.admitUserTurn>[0]["recovery"]>;
    } };
    assert.equal(req.content.recovery.mode, "checkpoint");
    const admitted = await backend.admitUserTurn(admitInput({
      sessionId, clientMessageId: req.clientMessageId, billingRequestId: "brq-" + req.clientMessageId,
      message: message(req.clientMessageId, req.content.text), recovery: req.content.recovery,
      recoveryJob: { jobId: job.jobId, leaseOwner: job.leaseOwner, leaseEpoch: job.leaseEpoch },
    }));
    assert.ok(admitted.kind === "admitted");
    assert.equal(await markRecoveryContainerReceipt(pool, {
      dispatchId: admitted.dispatch.dispatchId, dispatchAttemptNo: admitted.dispatch.attemptNo,
      expectedDispatchLeaseEpoch: admitted.dispatch.leaseEpoch,
    }), true);
    await fail(2, req.clientMessageId);
    const jobs = await pool.query(
      "SELECT status,pause_reason FROM turn_recovery_jobs WHERE session_id=$1 AND user_id=$2", [sessionId, UID]);
    assert.deepEqual(jobs.rows, [{ status: "paused", pause_reason: "automatic_silent_no_progress" }]);
    const snapshot = await backend.getClientSession(sessionId, CUSER, { view: "timeline" });
    assert.deepEqual(snapshot?.automaticRecoveries, []);
    assert.equal((snapshot?.messages as MessageLike[]).filter(m => m.id === "m-recovery-giveup-" + root).length, 1);
  });

  maybe("verified not-accepted source can replay exactly without inventing a tape", async () => {
    const sessionId = "s-dd-recovery-not-accepted";
    const sourceClientMessageId = "cm-dd-recovery-not-accepted-source";
    await backend.upsertClientSession(mkSession({
      id: sessionId,
      userId: CUSER,
      messages: [],
    }));
    const source = await backend.admitUserTurn(admitInput({
      sessionId,
      clientMessageId: sourceClientMessageId,
      billingRequestId: `brq-${sourceClientMessageId}`,
      message: {
        id: sourceClientMessageId,
        role: "user",
        text: "exact replay source",
        ts: 1,
      } as MessageLike & { id: string },
    }));
    assert.equal(source.kind, "admitted");
    await casToTerminal(pool, {
      dispatchId: (source as { dispatch: { dispatchId: string } }).dispatch.dispatchId,
      outcome: "not_accepted",
      failureCode: "model_authority_unavailable",
      clientNotified: true,
    });

    const identity = turnRecoveryIdentity(sessionId, sourceClientMessageId);
    const recovered = await backend.admitUserTurn(admitInput({
      sessionId,
      clientMessageId: identity.clientMessageId,
      billingRequestId: `brq-${identity.clientMessageId}`,
      message: {
        id: identity.clientMessageId,
        role: "user",
        text: "exact replay source",
        ts: 2,
      } as MessageLike & { id: string },
      recovery: {
        sourceClientMessageId,
        mode: "replay",
        automatic: true,
        rootClientMessageId: sourceClientMessageId,
        attempt: 1,
        max: 10,
      },
    }));
    assert.equal(recovered.kind, "admitted");
  });

  maybe("受理冲突表:fresh admitted → 同键 lease 活 already_owned → 异 hash immutable_conflict → 终态 completed dedup", async () => {
    await backend.upsertClientSession(mkSession({ id: "s-dd-admit-1", userId: CUSER }));
    const fresh = await backend.admitUserTurn(admitInput());
    assert.equal(fresh.kind, "admitted");
    assert.equal("workspaceMode" in fresh ? fresh.workspaceMode : null, "legacy");
    const d0 = (fresh as { dispatch: { dispatchId: string; anchorSeq: bigint | null } }).dispatch;
    assert.ok(d0.anchorSeq !== null, "受理事务内应带回 user 行 anchorSeq");
    // user 行已幂等落库(受理与 append 同事务)。
    const sess = await backend.getClientSession("s-dd-admit-1", CUSER);
    assert.ok(sess!.messages.some((m) => (m as { id?: string }).id === "cm-dd-1"));
    // 同键 lease 活 → already_owned(不开第二条执行)。
    const dup = await backend.admitUserTurn(admitInput({ dispatchId: randomUUID() }));
    assert.equal(dup.kind, "already_owned");
    // 同键异 hash → immutable_conflict(同 id 不同内容拒)。
    const mut = await backend.admitUserTurn(
      admitInput({ dispatchId: randomUUID(), requestHash: "x".repeat(64) }),
    );
    assert.equal(mut.kind, "immutable_conflict");
    // 终态 completed 后同键 → deduplicated(既有 outbound.ack 语义)。
    await casToTerminal(pool, { dispatchId: d0.dispatchId, outcome: "completed" });
    const dd = await backend.admitUserTurn(admitInput({ dispatchId: randomUUID() }));
    assert.equal(dd.kind, "deduplicated");
  });

  maybe("verified status atomically invalidates unified cursors and stays immediately after its skewed user", async () => {
    const sessionId = "s-dd-visible-status";
    const clientMessageId = "cm-dd-visible-status";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId: CUSER }));
    const admitted = await backend.admitUserTurn(admitInput({
      sessionId,
      clientMessageId,
      message: {
        id: clientMessageId,
        role: "user",
        text: "future-clock user",
        // Deliberately newer than the server terminal clock. Durable order,
        // not clock skew, must place the verified status after this row.
        ts: 9_000_000_000_000,
      } as MessageLike & { id: string },
    }));
    assert.equal(admitted.kind, "admitted");
    const dispatch = (admitted as { dispatch: { dispatchId: string } }).dispatch;

    const raw = (
      await pool.query<{ messages: string; next_seq: number }>(
        "SELECT messages,next_seq FROM client_sessions WHERE id=$1 AND user_id=$2",
        [sessionId, CUSER],
      )
    ).rows[0]!;
    const messages = JSON.parse(raw.messages) as MessageLike[];
    for (let seq = raw.next_seq; seq < raw.next_seq + 130; seq++) {
      messages.push({
        id: `status-tail-${seq}`,
        role: "assistant",
        text: `tail ${seq}`,
        ts: seq,
        _source: "server",
        _seq: seq,
        _orderSeq: seq,
      });
    }
    await pool.query(
      `UPDATE client_sessions
          SET messages=$3,message_count=$4,next_seq=$5,last_at=$6,updated_at=updated_at+1
        WHERE id=$1 AND user_id=$2`,
      [
        sessionId,
        CUSER,
        JSON.stringify(messages),
        messages.length,
        raw.next_seq + 130,
        raw.next_seq + 129,
      ],
    );
    assert.ok(await casToTerminal(pool, {
      dispatchId: dispatch.dispatchId,
      outcome: "executed_error",
      failureCode: "RESULT_RECOVERY_PENDING",
      clientNotified: false,
    }));

    const before = await backend.readClientTimelinePage(sessionId, CUSER, null, 100);
    assert.ok(before?.nextCursor, "long real timeline must issue an older-page cursor");
    const identityBefore = (
      await pool.query<{ history_revision: string; timeline_generation: string }>(
        "SELECT history_revision::text,timeline_generation::text FROM client_sessions WHERE id=$1 AND user_id=$2",
        [sessionId, CUSER],
      )
    ).rows[0]!;

    const counts = await runReconcileTick({
      pool,
      container: {
        rejectIfAbsent: async () => ({ kind: "unreachable" as const, detail: "not used" }),
        getDispatchState: async () => ({ kind: "unreachable" as const, detail: "not used" }),
      },
      assessBilling: async () => "not_billed",
      now: () => Date.now(),
    });
    assert.equal(counts.visibleFailures, 1);
    assert.equal(counts.notified, 1);

    const identityAfter = (
      await pool.query<{ history_revision: string; timeline_generation: string }>(
        "SELECT history_revision::text,timeline_generation::text FROM client_sessions WHERE id=$1 AND user_id=$2",
        [sessionId, CUSER],
      )
    ).rows[0]!;
    assert.equal(BigInt(identityAfter.history_revision), BigInt(identityBefore.history_revision) + 1n);
    assert.equal(BigInt(identityAfter.timeline_generation), BigInt(identityBefore.timeline_generation) + 1n);
    await assert.rejects(
      backend.readClientTimelinePage(sessionId, CUSER, before!.nextCursor, 100),
      { name: "ClientTimelineCursorStaleError" },
    );

    let cursor: ClientTimelineCursor | null = null;
    let hasMore = true;
    const all: MessageLike[] = [];
    while (hasMore) {
      const page = await backend.readClientTimelinePage(sessionId, CUSER, cursor, 100);
      assert.ok(page);
      all.unshift(...page.messages);
      cursor = page.nextCursor;
      hasMore = page.hasMore;
    }
    const userIndex = all.findIndex((message) => message.id === clientMessageId);
    const statusIndex = all.findIndex((message) => message.id === `turn-status:${dispatch.dispatchId}`);
    assert.equal(statusIndex, userIndex + 1);
    assert.equal(all[userIndex]!._orderSeq, all[statusIndex]!._orderSeq);
    assert.equal(all[statusIndex]!._timelineLogicalOrdinal, 1);
    assert.ok((all[userIndex]!.ts ?? 0) > (all[statusIndex]!.ts ?? 0),
      "clock skew fixture must prove timestamp sorting would have been wrong");

    const second = await runReconcileTick({
      pool,
      container: {
        rejectIfAbsent: async () => ({ kind: "unreachable" as const, detail: "not used" }),
        getDispatchState: async () => ({ kind: "unreachable" as const, detail: "not used" }),
      },
      assessBilling: async () => "not_billed",
    });
    assert.equal(second.visibleFailures, 0);
    const identityReplay = (
      await pool.query<{ timeline_generation: string }>(
        "SELECT timeline_generation::text FROM client_sessions WHERE id=$1 AND user_id=$2",
        [sessionId, CUSER],
      )
    ).rows[0]!;
    assert.equal(identityReplay.timeline_generation, identityAfter.timeline_generation);
  });

  maybe("超 4 MiB 用户消息受理为精确侧车:热行恒小、范围读无损、模型上下文仍取真实文本", async () => {
    const sessionId = "s-dd-large-user";
    const clientMessageId = "cm-dd-large-user";
    const text = `LARGE-USER-HEAD\n${"超长用户真实正文😀".repeat(300_000)}\nLARGE-USER-TAIL`;
    const exactModelText = "MODEL-VISIBLE\u0000EXACT-PROMPT";
    const replyTo = {
      messageId: "assistant-before-large-user",
      role: "assistant" as const,
      text: `QUOTE-HEAD\n${"被引用的完整历史回答".repeat(30_000)}\nQUOTE-TAIL`,
    };
    const expectedModelText = [
      formatMessageReplyPrompt(exactModelText, replyTo),
      "用户附带了以下图片(已保存到服务器本地):",
      "- `/home/agent/.openclaude/uploads/guide.png`",
    ].join("\n").replaceAll("\u0000", "\\u0000");
    assert.ok(Buffer.byteLength(text, "utf8") > 4 * 1024 * 1024);
    await backend.upsertClientSession(mkSession({ id: sessionId, userId: CUSER }));
    const admitted = await backend.admitUserTurn(admitInput({
      sessionId,
      clientMessageId,
      requestHash: sha256(text),
      message: {
        id: clientMessageId,
        role: "user",
        text,
        _modelText: exactModelText,
        _replyTo: replyTo,
        ts: 1_783_950_000_123,
        _media: [{ kind: "image", url: "/api/media/guide.png" }],
        _retryMedia: [
          { kind: "image", url: "/api/media/source.png", hidden: true },
          { kind: "image", url: "/api/media/guide.png" },
        ],
        _imageEdit: {
          clientJobId: "a".repeat(32),
          sourceIndex: 0,
          guideIndex: 1,
          width: 100,
          height: 80,
        },
        _routing: { model: "gpt-5.6-sol", teamMode: true, effortLevel: "high" },
        _sendAttempt: 2,
      } as MessageLike & { id: string },
    }));
    assert.equal(admitted.kind, "admitted");

    const hot = await pool.query<{ messages: string }>(
      "SELECT messages FROM client_sessions WHERE id=$1 AND user_id=$2",
      [sessionId, CUSER],
    );
    assert.ok(Buffer.byteLength(hot.rows[0]!.messages, "utf8") < 32 * 1024);
    const locator = (JSON.parse(hot.rows[0]!.messages) as MessageLike[])[0]!;
    assert.equal(locator.id, clientMessageId);
    assert.equal(locator.text, "");
    assert.equal(locator._payloadDeferred, true);
    assert.equal(locator._userPayloadDeferred, true);
    assert.equal(locator._userPayloadId, clientMessageId);
    assert.deepEqual(locator._routing, {
      model: "gpt-5.6-sol",
      teamMode: true,
      effortLevel: "high",
    });
    assert.equal(locator._sendAttempt, 2);
    assert.equal(locator._deferredRetryEligible, true);
    assert.equal(locator._media, undefined);
    assert.equal(locator._retryMedia, undefined);
    assert.equal(locator._imageEdit, undefined);
    assert.equal(locator._modelText, undefined);
    assert.ok(typeof locator._payloadBytes === "number" && locator._payloadBytes > 4 * 1024 * 1024);

    const metadata = await backend.readUserMessagePayload(
      sessionId, CUSER, clientMessageId, 0, 0,
    );
    assert.ok(metadata);
    assert.equal(metadata.payload.length, 0);
    assert.equal(metadata.totalBytes, locator._payloadBytes);
    assert.equal(metadata.contentSha256, locator._payloadSha256);
    const chunks: Buffer[] = [];
    for (let offset = 0; offset < metadata.totalBytes; offset += 1024 * 1024) {
      const chunk = await backend.readUserMessagePayload(
        sessionId,
        CUSER,
        clientMessageId,
        offset,
        Math.min(1024 * 1024, metadata.totalBytes - offset),
      );
      assert.ok(chunk);
      assert.equal(chunk.offset, offset);
      chunks.push(chunk.payload);
    }
    const raw = Buffer.concat(chunks);
    assert.equal(raw.length, metadata.totalBytes);
    assert.equal(sha256(raw), metadata.contentSha256);
    const decoded = JSON.parse(raw.toString("utf8")) as MessageLike;
    assert.equal(decoded.id, clientMessageId);
    assert.equal(decoded.role, "user");
    assert.equal(decoded.text, text);
    assert.equal(decoded._modelText, exactModelText);
    assert.deepEqual(decoded._replyTo, replyTo);
    assert.equal(decoded._source, "server");
    assert.deepEqual(decoded._retryMedia, [
      { kind: "image", url: "/api/media/source.png", hidden: true },
      { kind: "image", url: "/api/media/guide.png" },
    ]);
    assert.deepEqual(decoded._imageEdit, {
      clientJobId: "a".repeat(32),
      sourceIndex: 0,
      guideIndex: 1,
      width: 100,
      height: 80,
    });
    assert.deepEqual(decoded._routing, {
      model: "gpt-5.6-sol",
      teamMode: true,
      effortLevel: "high",
    });
    assert.equal(
      await backend.readUserMessagePayload(sessionId, "c:8", clientMessageId),
      null,
    );

    const modelContext = await backend.getEngineContextMessages(sessionId, CUSER, {
      contextWindow: null,
    });
    assert.equal(modelContext?.length, 1);
    assert.equal(modelContext?.[0]?.role, "user");
    assert.equal(modelContext?.[0]?.text, expectedModelText);
    assert.equal(modelContext?.[0]?.text?.includes("\u0000"), false);
    assert.equal((modelContext?.[0] as MessageLike)._userPayloadDeferred, undefined);

    const finiteModelContext = await backend.getEngineContextMessages(sessionId, CUSER, {
      contextWindow: 1_000_000,
    });
    assert.equal(finiteModelContext?.length, 1);
    assert.equal(finiteModelContext?.[0]?.text, expectedModelText);
    assert.equal(finiteModelContext?.[0]?.text?.includes("\u0000"), false);
    const sidecar = (
      await pool.query<{ text_payload: string }>(
        `SELECT text_payload FROM client_session_user_payloads
          WHERE session_id=$1 AND user_id=$2 AND msg_id=$3`,
        [sessionId, CUSER, clientMessageId],
      )
    ).rows[0]!.text_payload;
    assert.equal(sidecar, expectedModelText);
    assert.equal(sidecar.includes("\u0000"), false);

    const refreshedBackend = createPgSessionsBackend(pool, { expectedGeneration: GENERATION });
    const refreshedMetadata = await refreshedBackend.readUserMessagePayload(
      sessionId, CUSER, clientMessageId, 0, 0,
    );
    assert.equal(refreshedMetadata?.contentSha256, metadata.contentSha256);
    assert.equal(refreshedMetadata?.totalBytes, metadata.totalBytes);
    const refreshedContext = await refreshedBackend.getEngineContextMessages(sessionId, CUSER, {
      contextWindow: null,
    });
    assert.equal(refreshedContext?.[0]?.text, expectedModelText);
  });

  maybe("tape-state 单 statement 同时返回租户内 tape + dispatch lease 证据", async () => {
    await backend.upsertClientSession(mkSession({ id: "s-dd-lease-1", userId: CUSER }));
    const admitted = await backend.admitUserTurn(
      admitInput({ sessionId: "s-dd-lease-1", clientMessageId: "cm-dd-lease-1" }),
    );
    assert.equal(admitted.kind, "admitted");
    const dispatch = (admitted as {
      dispatch: { dispatchId: string; leaseEpoch: number };
    }).dispatch;

    const fresh = await backend.getTurnTapeStateByDispatch(CUSER, dispatch.dispatchId, 1);
    assert.deepEqual(fresh, { state: "none", status: null, dispatchLeaseActive: true, gatewayShutdownEvidence: false,
      dispatchStatus: "admitted", dispatchOutcome: null, producerFenced: false });
    assert.deepEqual(
      await backend.getTurnTapeStateByDispatch("c:8", dispatch.dispatchId, 1),
      { state: "none", status: null, dispatchLeaseActive: false, gatewayShutdownEvidence: false,
        dispatchStatus: "absent", dispatchOutcome: null, producerFenced: false },
      "错误租户不能观察 lease",
    );
    assert.deepEqual(
      await backend.getTurnTapeStateByDispatch(CUSER, dispatch.dispatchId, 2),
      { state: "none", status: null, dispatchLeaseActive: false, gatewayShutdownEvidence: false,
        dispatchStatus: "absent", dispatchOutcome: null, producerFenced: false },
      "attemptNo 必须同样参与 lease scope",
    );

    assert.ok(await casAdmittedToAccepted(pool, {
      dispatchId: dispatch.dispatchId,
      expectedEpoch: dispatch.leaseEpoch,
    }));
    assert.equal(
      (await backend.getTurnTapeStateByDispatch(CUSER, dispatch.dispatchId, 1))
        .dispatchLeaseActive,
      true,
      "accepted 行在短租约有效期内仍是 secondary fence",
    );

    await pool.query(
      "UPDATE turn_dispatches SET lease_until = statement_timestamp() - interval '1 second' WHERE dispatch_id = $1",
      [dispatch.dispatchId],
    );
    assert.equal(
      (await backend.getTurnTapeStateByDispatch(CUSER, dispatch.dispatchId, 1))
        .dispatchLeaseActive,
      false,
      "过期 lease 不再延后恢复",
    );

    await backend.upsertClientSession(mkSession({ id: "s-dd-lease-2", userId: CUSER }));
    const rejectingAdmit = await backend.admitUserTurn(
      admitInput({ sessionId: "s-dd-lease-2", clientMessageId: "cm-dd-lease-2" }),
    );
    assert.equal(rejectingAdmit.kind, "admitted");
    const rejectingDispatch = (rejectingAdmit as {
      dispatch: { dispatchId: string; leaseEpoch: number };
    }).dispatch;
    assert.ok(await casAdmittedToRejecting(pool, {
      dispatchId: rejectingDispatch.dispatchId,
      expectedEpoch: rejectingDispatch.leaseEpoch,
      ownerId: "reconciler-test",
    }));
    assert.equal(
      (await backend.getTurnTapeStateByDispatch(CUSER, rejectingDispatch.dispatchId, 1))
        .dispatchLeaseActive,
      false,
      "rejecting 不属于 lease-active open execution set",
    );

    await pool.query(
      `UPDATE turn_dispatches
          SET shutdown_ctx = jsonb_build_object('gatewayExitedAt', '2026-08-20T00:00:00.000Z')
        WHERE dispatch_id = $1`,
      [dispatch.dispatchId],
    );
    assert.equal(
      (await backend.getTurnTapeStateByDispatch(CUSER, dispatch.dispatchId, 1))
        .gatewayShutdownEvidence,
      true,
      "dispatch 级停机证据必须出现在 tape-state 快照里",
    );
    await pool.query(
      "UPDATE turn_dispatches SET status='terminal', outcome='interrupted', producer_fenced_at=NOW() WHERE dispatch_id=$1",
      [dispatch.dispatchId],
    );
    const terminal = await backend.getTurnTapeStateByDispatch(CUSER, dispatch.dispatchId, 1);
    assert.equal(terminal.dispatchStatus, "terminal");
    assert.equal(terminal.dispatchOutcome, "interrupted");
    assert.equal(terminal.producerFenced, true);
    assert.equal(terminal.state, "none");

  });

  maybe("受理即建行(PUT-vs-WS 竞态根治):无预建行 admitted;ensure PUT 后到 rejected_stale;墓碑/他人行不动", async () => {
    // ① 无预建行(前端 ensure PUT 尚未到达,2026-07-18 线上新会话首条消息必失败根因):
    //    受理事务自建行 → admitted,user 行、自动标题与 anchorSeq 同事务落地。
    const firstText =
      "请分析这张截图里的会话自动命名问题,并说明为什么首条消息后仍然显示新会话。".repeat(2);
    const expectedTitle = `${firstText.slice(0, 50)}…`;
    const fresh = await backend.admitUserTurn(
      admitInput({
        sessionId: "s-dd-race-1",
        clientMessageId: "cm-dd-race-1",
        message: {
          id: "cm-dd-race-1",
          role: "user",
          text: firstText,
          ts: 1_783_950_000_000,
        },
      }),
    );
    assert.equal(fresh.kind, "admitted");
    assert.ok((fresh as { dispatch: { anchorSeq: bigint | null } }).dispatch.anchorSeq !== null);
    const sess = await backend.getClientSession("s-dd-race-1", CUSER);
    assert.ok(sess);
    assert.equal(sess.agentId, "main");
    assert.equal(sess.title, expectedTitle);
    assert.ok(sess.messages.some((m) => (m as { id?: string }).id === "cm-dd-race-1"));
    // ② 后到的 ensure PUT(messages:[]、baseSyncedAt=0)→ rejected_stale 空操作,user 行与标题不丢。
    const late = await backend.upsertClientSession(
      mkSession({ id: "s-dd-race-1", userId: CUSER, updatedAt: 0 }),
      0,
    );
    assert.equal(late, "rejected_stale");
    const after = await backend.getClientSession("s-dd-race-1", CUSER);
    assert.ok(after!.messages.some((m) => (m as { id?: string }).id === "cm-dd-race-1"));
    assert.equal(after!.title, expectedTitle);
    // ③ 墓碑不复活:已删会话受理仍 session_deleted。
    await backend.upsertClientSession(mkSession({ id: "s-dd-race-2", userId: CUSER }));
    await backend.deleteClientSession("s-dd-race-2", CUSER);
    const tomb = await backend.admitUserTurn(
      admitInput({ sessionId: "s-dd-race-2", clientMessageId: "cm-dd-race-2" }),
    );
    assert.equal(tomb.kind, "session_deleted");
    // ④ 同 id 他人行不劫持:受理 session_not_found,原行归属不变。
    await backend.upsertClientSession(mkSession({ id: "s-dd-race-3", userId: "c:8" }));
    const foreign = await backend.admitUserTurn(
      admitInput({ sessionId: "s-dd-race-3", clientMessageId: "cm-dd-race-3" }),
    );
    assert.equal(foreign.kind, "session_not_found");
    const owner = await pool.query<{ user_id: string }>(
      "SELECT user_id FROM client_sessions WHERE id = 's-dd-race-3'",
    );
    assert.equal(owner.rows[0]!.user_id, "c:8");
  });

  maybe("⓪ 会话亡自动结案:墓碑会话的 open dispatch 入扫描并可结案;活会话不误伤", async () => {
    // 墓碑路径:admit(短租约)→ 删会话 → scanOpenSessionGone 捞出 → manual(session_deleted)+机器 resolution。
    await backend.upsertClientSession(mkSession({ id: "s-dd-gone-1", userId: CUSER }));
    const admit = await backend.admitUserTurn(
      admitInput({ sessionId: "s-dd-gone-1", clientMessageId: "cm-dd-gone-1", leaseTtlMs: 1 }),
    );
    assert.equal(admit.kind, "admitted");
    const d = (admit as { dispatch: { dispatchId: string } }).dispatch;
    await backend.deleteClientSession("s-dd-gone-1", CUSER);
    const future = Date.now() + 5_000; // 租约(1ms TTL)必已过期
    const rows = await scanOpenSessionGone(pool, { minAgeMs: 0, limit: 50, now: future });
    assert.ok(rows.some((r) => r.dispatchId === d.dispatchId), "墓碑会话的 open dispatch 应入扫描");
    const held = await casToManualReconcile(pool, {
      dispatchId: d.dispatchId,
      conflictReason: "session_deleted",
      fromStatuses: ["admitted", "accepted", "rejecting"],
    });
    assert.ok(held);
    assert.ok(await resolveManualReconcile(pool, { dispatchId: d.dispatchId, resolution: "auto_closed:session_deleted" }));
    const after = await getDispatch(pool, d.dispatchId);
    assert.equal(after!.status, "manual_reconcile");
    assert.equal(after!.resolution, "auto_closed:session_deleted");
    // 已结案 → 不再入扫描(status 出 open 三态)。
    const again = await scanOpenSessionGone(pool, { minAgeMs: 0, limit: 50, now: future });
    assert.ok(!again.some((r) => r.dispatchId === d.dispatchId));
    // 活会话不误伤:同样短租约过期,但会话未删 → 不入扫描(交 ① 分支容器求证)。
    await backend.upsertClientSession(mkSession({ id: "s-dd-gone-2", userId: CUSER }));
    const admit2 = await backend.admitUserTurn(
      admitInput({ sessionId: "s-dd-gone-2", clientMessageId: "cm-dd-gone-2", leaseTtlMs: 1 }),
    );
    assert.equal(admit2.kind, "admitted");
    const d2 = (admit2 as { dispatch: { dispatchId: string } }).dispatch;
    const live = await scanOpenSessionGone(pool, { minAgeMs: 0, limit: 50, now: future });
    assert.ok(!live.some((r) => r.dispatchId === d2.dispatchId), "活会话的 dispatch 不得被会话亡臂误伤");
  });

  maybe("Phase A and Phase B finalize do not deadlock with concurrent live stream FK insert (OCV5-1502)", async () => {
    const runRace = async (mode: "phaseA" | "phaseB") => {
      const sessionId = `s-live-fk-deadlock-${mode}`;
      const clientMessageId = `cm-live-fk-deadlock-${mode}`;
      await backend.upsertClientSession(mkSession({ id: sessionId, userId: CUSER }));
      const admit = await backend.admitUserTurn(admitInput({ sessionId, clientMessageId }));
      assert.equal(admit.kind, "admitted");
      const { dispatchId, attemptNo } = (admit as {
        dispatch: { dispatchId: string; attemptNo: number };
      }).dispatch;
      const tape = buildTape({
        sessionId,
        agentId: "main",
        turnIndex: 1,
        status: "interrupted",
        turnKey: (mode === "phaseA" ? "a" : "b").repeat(64),
        text: "本轮已由用户停止。",
        createdAt: 1_783_950_100_000,
      });
      if (mode === "phaseB") {
        for (const part of tape.parts) {
          await backend.stageLosslessTurnTapePart(CUSER, part.request, part.bytes, {
            dispatchId,
            attemptNo,
          });
        }
      }
      const holder = await pool.connect();
      try {
        await holder.query("BEGIN");
        // Exact first lock of persistGatewayLiveFrame / persistGatewayLiveFrameBatch.
        await holder.query(
          `SELECT dispatch_id::text FROM turn_dispatches
            WHERE dispatch_id=$1::uuid FOR UPDATE`,
          [dispatchId],
        );
        const finalizePromise =
          mode === "phaseA"
            ? backend.commitVisibleLosslessTurnTape!(CUSER, {
                ...tape.finalize,
                action: "visible",
                dispatchId,
                attemptNo,
                settlement: {
                  billingAnchorId: `srv-${sessionId}-main-t1`,
                  engineBillings: [],
                  text: "本轮已由用户停止。",
                  ts: 1_783_950_100_000,
                },
              })
            : backend.finalizeLosslessTurnTape(CUSER, {
                ...tape.finalize,
                dispatchId,
                attemptNo,
              });

        // Wait until finalize holds its client_sessions row lock and is blocked
        // at convergeDispatchOnFinalize's turn_dispatches FOR UPDATE.
        let blockedLocks = 0;
        for (let probe = 0; probe < 60 && blockedLocks === 0; probe += 1) {
          await new Promise((resolve) => setTimeout(resolve, 25));
          blockedLocks = Number(
            (
              await pool.query<{ count: string }>(
                "SELECT COUNT(*)::text AS count FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND pid <> pg_backend_pid()",
              )
            ).rows[0]?.count ?? "0",
          );
        }
        assert.ok(blockedLocks > 0, `${mode}: finalize must block on turn_dispatches lock`);

        // Exact FK-checked upsert from persistGatewayLiveFrame: acquires FOR KEY SHARE
        // on client_sessions(id). Would deadlock against SELECT ... FROM client_sessions FOR UPDATE.
        const streamKey = `dispatch:${dispatchId}:${attemptNo}`;
        await holder.query(
          `INSERT INTO client_session_live_streams
             (stream_key,session_id,user_id,client_message_id,dispatch_id,attempt_no,
              agent_container_id,source,projection_source)
           VALUES ($1,$2,$3,$4,$5::uuid,$6,448,'gateway','live')
           ON CONFLICT (stream_key) DO UPDATE SET updated_at=NOW()`,
          [streamKey, sessionId, CUSER, clientMessageId, dispatchId, attemptNo],
        );
        await holder.query("COMMIT");

        const result = await finalizePromise;
        assert.equal(result.applied, "finalized");
      } catch (err) {
        try { await holder.query("ROLLBACK"); } catch { /* ignore */ }
        throw err;
      } finally {
        holder.release();
      }
    };

    await runRace("phaseA");
    await runRace("phaseB");
  });

  maybe("visible precommit closes display before the first multipart part", async () => {
    const sessionId = "s-dd-visible-precommit";
    const clientMessageId = "cm-dd-visible-precommit";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId: CUSER }));
    const admit = await backend.admitUserTurn(
      admitInput({ sessionId, clientMessageId }),
    );
    assert.equal(admit.kind, "admitted");
    const d = (admit as { dispatch: { dispatchId: string } }).dispatch;
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 11,
      status: "completed",
      turnKey: "7".repeat(64),
      text: "visible before any part",
      createdAt: 1_783_950_050_000,
    });
    assert.ok(backend.commitVisibleLosslessTurnTape);
    const visible = await backend.commitVisibleLosslessTurnTape(CUSER, {
      ...tape.finalize,
      action: "visible",
      dispatchId: d.dispatchId,
      attemptNo: 1,
      settlement: {
        billingAnchorId: `srv-${sessionId}-main-t11`,
        engineBillings: [],
        text: "visible before any part",
        ts: 1_783_950_050_000,
      },
    });
    assert.equal(visible.applied, "finalized");
    assert.equal(visible.newlyVisible, true);
    assert.equal(visible.clientMessageId, clientMessageId);

    const partCount = Number((await pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM client_session_turn_tape_parts
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
      [sessionId, CUSER, tape.finalize.tapeId],
    )).rows[0]!.n);
    assert.equal(partCount, 0, "display commit must not read or stage multipart bytes");
    const materializationJobs = Number((await pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM turn_tape_materialization_jobs
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
      [sessionId, CUSER, tape.finalize.tapeId],
    )).rows[0]!.n);
    assert.equal(materializationJobs, 0, "materialization waits until every part is staged");

    const hydrated = await backend.getClientSession(sessionId, CUSER);
    assert.equal(
      (hydrated!.messages as MessageLike[]).find((m) => m.role === "assistant")?.text,
      "visible before any part",
    );
    const dispatch = await getDispatch(pool, d.dispatchId);
    assert.equal(dispatch!.status, "terminal");
    assert.equal(dispatch!.outcome, "completed");

    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(CUSER, part.request, part.bytes, {
        dispatchId: d.dispatchId,
        attemptNo: 1,
      });
    }
    const afterParts = await backend.finalizeLosslessTurnTape(CUSER, {
      ...tape.finalize,
      dispatchId: d.dispatchId,
      attemptNo: 1,
      settlement: {
        billingAnchorId: `srv-${sessionId}-main-t11`,
        engineBillings: [],
        text: "visible before any part",
        ts: 1_783_950_050_000,
      },
    }, { materialize: false });
    assert.equal(afterParts.applied, "finalized");
    const jobsAfterParts = Number((await pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM turn_tape_materialization_jobs
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
      [sessionId, CUSER, tape.finalize.tapeId],
    )).rows[0]!.n);
    assert.equal(jobsAfterParts, 1, "parts-ready finalize hands the tape to Phase B");
  });

  maybe("finalize 收敛(§2.4):tape header 带 dispatch 身份 → dispatch terminal(outcome=tape.status)", async () => {
    await backend.upsertClientSession(mkSession({ id: "s-dd-conv-2", userId: CUSER }));
    const admit = await backend.admitUserTurn(
      admitInput({ sessionId: "s-dd-conv-2", clientMessageId: "cm-dd-2" }),
    );
    assert.equal(admit.kind, "admitted");
    const d = (admit as { dispatch: { dispatchId: string } }).dispatch;
    const tape = buildTape({
      sessionId: "s-dd-conv-2", agentId: "main", turnIndex: 1, status: "completed",
      turnKey: "a".repeat(64), text: "回复正文", createdAt: 1_783_950_100_000,
    });
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(CUSER, part.request, part.bytes, {
        dispatchId: d.dispatchId, attemptNo: 1,
      });
    }
    assert.equal((await backend.finalizeLosslessTurnTape(CUSER, tape.finalize)).applied, "finalized");
    const row = await getDispatch(pool, d.dispatchId);
    assert.equal(row!.status, "terminal");
    assert.equal(row!.outcome, "completed");
    // tape 三态查询(容器 boot recovery 契约):finalized + 精确 status(M1)。
    const tapeState = await backend.getTurnTapeStateByDispatch(CUSER, d.dispatchId, 1);
    assert.equal(tapeState.state, "finalized");
    assert.equal(tapeState.status, "completed");
    assert.equal(tapeState.dispatchLeaseActive, false);
  });

  for (const tapeStatus of ["completed", "interrupted", "crashed"] as const) {
    maybe(`recovery sentinel + late ${tapeStatus} tape → timeline removes placeholder and keeps real outcome`, async () => {
      const suffix = tapeStatus.slice(0, 4);
      const sessionId = `s-dd-recovery-${suffix}`;
      const clientMessageId = `cm-dd-recovery-${suffix}`;
      await backend.upsertClientSession(mkSession({ id: sessionId, userId: CUSER }));
      const admit = await backend.admitUserTurn(
        admitInput({ sessionId, clientMessageId }),
      );
      assert.equal(admit.kind, "admitted");
      const d = (admit as { dispatch: { dispatchId: string } }).dispatch;
      assert.ok(await casToTerminal(pool, {
        dispatchId: d.dispatchId,
        outcome: "executed_error",
        failureCode: "RESULT_RECOVERY_PENDING",
        clientNotified: true,
      }));
      const before = await backend.getClientSession(sessionId, CUSER, { view: "timeline" });
      assert.ok(before!.messages.some((m) => (m as MessageLike)._turnStatusRecord === true));

      const tape = buildTape({
        sessionId,
        agentId: "main",
        turnIndex: 1,
        status: tapeStatus,
        turnKey: createHash("sha256").update(tapeStatus).digest("hex"),
        text: `real ${tapeStatus} transcript`,
        createdAt: 1_783_950_150_000,
      });
      for (const part of tape.parts) {
        await backend.stageLosslessTurnTapePart(CUSER, part.request, part.bytes, {
          dispatchId: d.dispatchId,
          attemptNo: 1,
        });
      }
      assert.equal(
        (await backend.finalizeLosslessTurnTape(CUSER, tape.finalize)).applied,
        "finalized",
      );
      const row = await getDispatch(pool, d.dispatchId);
      assert.equal(row!.status, "terminal");
      assert.equal(row!.outcome, tapeStatus);
      assert.equal(row!.failureCode, tapeStatus === "completed" ? null : tapeStatus);
      assert.equal(row!.clientNotified, false);
      const after = await backend.getClientSession(sessionId, CUSER, { view: "timeline" });
      assert.ok(!after!.messages.some((m) => (m as MessageLike)._turnStatusRecord === true));
      const finalRecord = (after!.messages as MessageLike[]).find((m) => m.role === "assistant");
      assert.equal(finalRecord?.text, `real ${tapeStatus} transcript`);
      assert.equal(finalRecord?._timelineRecord, true);
    });
  }

  maybe("crashed finalize 把 settlement.errorCode=SERVICE_RESTART 写入 failure_code", async () => {
    const sessionId = "s-dd-sr-finalize";
    const clientMessageId = "cm-dd-sr-finalize";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId: CUSER }));
    const admit = await backend.admitUserTurn(admitInput({ sessionId, clientMessageId }));
    assert.equal(admit.kind, "admitted");
    const d = (admit as { dispatch: { dispatchId: string } }).dispatch;
    const tape = buildTape({
      sessionId, agentId: "main", turnIndex: 1, status: "crashed",
      turnKey: "c".repeat(64), text: "", createdAt: 1_783_950_160_000,
    });
    assert.ok(backend.commitVisibleLosslessTurnTape);
    const visible = await backend.commitVisibleLosslessTurnTape(CUSER, {
      ...tape.finalize,
      action: "visible",
      dispatchId: d.dispatchId,
      attemptNo: 1,
      settlement: {
        billingAnchorId: `srv-${sessionId}-main-t1`,
        engineBillings: [],
        text: "",
        ts: 1_783_950_160_000,
        errorCode: "SERVICE_RESTART",
      },
    });
    assert.equal(visible.applied, "finalized");
    const row = await getDispatch(pool, d.dispatchId);
    assert.equal(row!.status, "terminal");
    assert.equal(row!.outcome, "crashed");
    assert.equal(row!.failureCode, "SERVICE_RESTART");
  });

  // OCV5-646 (t1134u): the turn streamed an answer and tool steps, then a
  // gateway restart staged the inbox-only SERVICE_RESTART tape (text ''). The
  // records must carry what was streamed, and survive the frame prune.
  maybe("OCV5-646 boot-recovery SERVICE_RESTART tape keeps the streamed answer after prune", async () => {
    const restartTape = (sessionId: string, clientMessageId: string, dispatchId: string, turnKey: string) =>
      buildTape({
        agentId: "main",
        sessionId,
        turnIndex: 1,
        clientMessageId,
        status: "crashed",
        turnKey,
        createdAt: 1_783_950_170_000,
        text: "",
        errorCode: "SERVICE_RESTART",
        errorDetail: "任务因服务重启中断，此前已生成的过程已完整保留",
        dispatchId,
        attemptNo: 1,
      });
    const finalizeRestart = async (sessionId: string, clientMessageId: string, turnKey: string,
      frames: Array<Record<string, unknown>>) => {
      await backend.upsertClientSession(mkSession({ id: sessionId, userId: CUSER }));
      const admit = await backend.admitUserTurn(admitInput({ sessionId, clientMessageId }));
      assert.equal(admit.kind, "admitted");
      const dispatchId = (admit as { dispatch: { dispatchId: string } }).dispatch.dispatchId;
      const sessionKey = `agent:main:webchat:dm:${sessionId}`;
      for (const [index, frame] of frames.entries()) {
        const frameSeq = index + 1;
        await persistGatewayLiveFrame(pool, {
          uid: UID,
          sessionId,
          clientMessageId,
          agentContainerId: 1,
          sessionKey,
          frameSeq,
          payload: JSON.stringify({ sessionKey, frameSeq, clientMessageId, peer: { id: sessionId, kind: "dm" }, ...frame }),
        });
      }
      const tape = restartTape(sessionId, clientMessageId, dispatchId, turnKey);
      for (const part of tape.parts) {
        await backend.stageLosslessTurnTapePart(CUSER, part.request, part.bytes, { dispatchId, attemptNo: 1 });
      }
      assert.equal((await backend.finalizeLosslessTurnTape(CUSER, tape.finalize)).applied, "finalized");
      const records = await pool.query<{ role: string; payload: Buffer }>(
        `SELECT role,payload FROM client_session_turn_tape_records
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3 ORDER BY ordinal`,
        [sessionId, CUSER, tape.finalize.tapeId],
      );
      return records.rows.map((row) => ({
        role: row.role,
        payload: JSON.parse(Buffer.from(row.payload).toString("utf8")) as Record<string, unknown>,
      }));
    };
    const message = (blocks: Array<Record<string, unknown>>) => ({ type: "outbound.message", blocks });

    const sessionId = "s-ocv5-646-fold";
    const records = await finalizeRestart(sessionId, "cm-ocv5-646-fold", "d".repeat(64), [
      message([{ kind: "thinking", text: "先核对故障", messageId: "m1" }]),
      message([{ kind: "text", text: "要根治，", messageId: "m1" }]),
      message([{ kind: "text", text: "不能只加一次重试。", messageId: "m1" }]),
      message([{ kind: "tool_use", blockId: "tu-1", toolName: "Bash", inputJson: { command: "ls" }, inputPreview: "ls" }]),
      { type: "outbound.permission_request", requestId: "perm-1", toolName: "Bash" },
      message([{ kind: "tool_result", toolUseBlockId: "tu-1", toolName: "Bash", output: "a.ts" }]),
      message([{ kind: "tool_use", blockId: "tu-2", toolName: "Read", inputPreview: "b.ts" }]),
    ]);
    assert.deepEqual(records.map((row) => row.role), ["thinking", "tool", "tool", "assistant"]);
    const answer = records.at(-1)!.payload;
    assert.equal(answer.text, "要根治，不能只加一次重试。");
    assert.equal(answer._errorCode, "SERVICE_RESTART");
    assert.equal(records[1]!.payload.output, "a.ts");
    assert.equal(records[2]!.payload.partial, true);

    await pruneProjectedLiveFrames(pool, { batchSize: 100 });
    const left = await pool.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM client_session_live_frames f
         JOIN client_session_live_streams s ON s.stream_key=f.stream_key
        WHERE s.session_id=$1`,
      [sessionId],
    );
    assert.equal(left.rows[0]!.n, "0");
    const timeline = await backend.getClientSession(sessionId, CUSER, { view: "timeline" });
    const shown = (timeline!.messages as MessageLike[]).find((m) => m.role === "assistant" && m._errorCode === "SERVICE_RESTART");
    assert.equal(shown?.text, "要根治，不能只加一次重试。");

    // No frames: the synthetic row is materialized exactly as before.
    const bare = await finalizeRestart("s-ocv5-646-bare", "cm-ocv5-646-bare", "e".repeat(64), []);
    assert.deepEqual(bare.map((row) => row.role), ["assistant"]);
    assert.equal(bare[0]!.payload.text, "任务因服务重启中断，此前已生成的过程已完整保留");
    assert.equal(bare[0]!.payload._isError, true);

    // Codex r1/r2: a straggler frame between two prepare attempts must not
    // change the record set (immutable record identity on retry). Frames that
    // reach the dispatch row lock after Phase A are dropped.
    const lateSession = "s-ocv5-646-late";
    const lateCmid = "cm-ocv5-646-late";
    await backend.upsertClientSession(mkSession({ id: lateSession, userId: CUSER }));
    const lateAdmit = await backend.admitUserTurn(admitInput({ sessionId: lateSession, clientMessageId: lateCmid }));
    assert.equal(lateAdmit.kind, "admitted");
    const lateDispatch = (lateAdmit as { dispatch: { dispatchId: string } }).dispatch.dispatchId;
    const lateKey = `agent:main:webchat:dm:${lateSession}`;
    const lateFrame = (frameSeq: number, blocks: Array<Record<string, unknown>>) =>
      persistGatewayLiveFrame(pool, {
        uid: UID, sessionId: lateSession, clientMessageId: lateCmid, agentContainerId: 1, sessionKey: lateKey,
        frameSeq,
        payload: JSON.stringify({ type: "outbound.message", sessionKey: lateKey, frameSeq, clientMessageId: lateCmid,
          peer: { id: lateSession, kind: "dm" }, blocks }),
      });
    await lateFrame(1, [{ kind: "tool_use", blockId: "tu-a", toolName: "Bash", inputPreview: "ls" }]);
    await lateFrame(2, [{ kind: "text", text: "先看目录。", messageId: "m1" }]);
    const lateTape = restartTape(lateSession, lateCmid, lateDispatch, "f".repeat(64));
    for (const part of lateTape.parts) {
      await backend.stageLosslessTurnTapePart(CUSER, part.request, part.bytes, { dispatchId: lateDispatch, attemptNo: 1 });
    }
    // as gateway buildLosslessTurnTapeRequests sends the boot-recovery tape
    const lateFinalize = {
      ...lateTape.finalize,
      settlement: {
        billingAnchorId: `srv-${lateSession}-main-t1`,
        engineBillings: [],
        text: "",
        ts: 1_783_950_170_000,
        errorCode: "SERVICE_RESTART",
      },
    };
    await backend.finalizeLosslessTurnTape(CUSER, lateFinalize, { materialize: false });
    const format = (await pool.query<{ f: number }>(
      `SELECT record_storage_format AS f FROM client_session_turn_tapes
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
      [lateSession, CUSER, lateTape.finalize.tapeId],
    )).rows[0]!.f as 2 | 3;
    const first = await _prepareLosslessTurnTapeOutsideLocks(pool, CUSER, lateFinalize, format);
    assert.ok(first);
    await _stagePreparedLosslessTurnRecords(pool, CUSER, lateFinalize, first);
    await lateFrame(3, [{ kind: "tool_use", blockId: "tu-b", toolName: "Read", inputPreview: "late" }]);
    const lateCount = await pool.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM client_session_live_frames f
         JOIN client_session_live_streams s ON s.stream_key=f.stream_key
        WHERE s.dispatch_id=$1::uuid`,
      [lateDispatch],
    );
    assert.equal(lateCount.rows[0]!.n, "2");
    assert.equal((await backend.finalizeLosslessTurnTape(CUSER, lateFinalize)).applied, "finalized");
    const lateRecords = await pool.query<{ msg_id: string; role: string }>(
      `SELECT msg_id,role FROM client_session_turn_tape_records
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3 ORDER BY ordinal`,
      [lateSession, CUSER, lateTape.finalize.tapeId],
    );
    assert.deepEqual(lateRecords.rows.map((row) => row.msg_id), first.turn.records.map((record) => record.id));
    assert.deepEqual(lateRecords.rows.map((row) => row.role), ["tool", "assistant"]);
  });

  maybe("SERVICE_RESTART sentinel + late completed 清 failure_code; late crash 写真实码", async () => {
    for (const [tapeStatus, expectedCode] of [
      ["completed", null],
      ["crashed", "ENGINE_FAULT"],
    ] as const) {
      const suffix = tapeStatus.slice(0, 4);
      const sessionId = `s-dd-sr-late-${suffix}`;
      const clientMessageId = `cm-dd-sr-late-${suffix}`;
      await backend.upsertClientSession(mkSession({ id: sessionId, userId: CUSER }));
      const admit = await backend.admitUserTurn(admitInput({ sessionId, clientMessageId }));
      assert.equal(admit.kind, "admitted");
      const d = (admit as { dispatch: { dispatchId: string } }).dispatch;
      assert.ok(await casToTerminal(pool, {
        dispatchId: d.dispatchId,
        outcome: "executed_error",
        failureCode: "SERVICE_RESTART",
        clientNotified: true,
      }));
      const tape = buildTape({
        sessionId,
        agentId: "main",
        turnIndex: 1,
        status: tapeStatus,
        turnKey: createHash("sha256").update(`sr-${tapeStatus}`).digest("hex"),
        text: `late ${tapeStatus}`,
        createdAt: 1_783_950_170_000,
      });
      for (const part of tape.parts) {
        await backend.stageLosslessTurnTapePart(CUSER, part.request, part.bytes, {
          dispatchId: d.dispatchId,
          attemptNo: 1,
        });
      }
      const finalize = tapeStatus === "crashed"
        ? {
            ...tape.finalize,
            settlement: {
              billingAnchorId: `srv-${sessionId}-main-t1`,
              engineBillings: [],
              text: `late ${tapeStatus}`,
              ts: 1_783_950_170_000,
              errorCode: "ENGINE_FAULT",
            },
          }
        : tape.finalize;
      assert.equal((await backend.finalizeLosslessTurnTape(CUSER, finalize)).applied, "finalized");
      const row = await getDispatch(pool, d.dispatchId);
      assert.equal(row!.status, "terminal");
      assert.equal(row!.outcome, tapeStatus);
      assert.equal(row!.failureCode, expectedCode);
    }
  });

  maybe("late tape(§7.9):verified failure → true tape finalize moves dispatch to manual and timeline shows only truth", async () => {
    await backend.upsertClientSession(mkSession({ id: "s-dd-late-3", userId: CUSER }));
    const admit = await backend.admitUserTurn(
      admitInput({ sessionId: "s-dd-late-3", clientMessageId: "cm-dd-3" }),
    );
    const d = (admit as { dispatch: { dispatchId: string; anchorSeq: bigint | null } }).dispatch;
    // reconciler 误判路径:terminal(not_accepted) 且同事务 no-billing proof 已完成。
    await casToTerminal(pool, {
      dispatchId: d.dispatchId, outcome: "not_accepted", failureCode: "dispatch_lost",
    });
    await pool.query(
      "UPDATE turn_dispatches SET client_notified=TRUE WHERE dispatch_id=$1",
      [d.dispatchId],
    );
    const revisionBefore = BigInt((await pool.query<{ history_revision: string }>(
      "SELECT history_revision FROM client_sessions WHERE id = $1 AND user_id = $2",
      ["s-dd-late-3", CUSER],
    )).rows[0]!.history_revision);
    // Browser timeline reads the durable status directly; exact engine context
    // never receives this UI status record.
    const timelineRead = await backend.getClientSession("s-dd-late-3", CUSER, { view: "timeline" });
    assert.ok(timelineRead!.messages.some((m) => (m as MessageLike)._turnStatusRecord === true));
    const exactRead = await backend.getClientSession("s-dd-late-3", CUSER);
    assert.ok(!exactRead!.messages.some((m) => (m as MessageLike)._turnStatusRecord === true));
    // late true tape arrives:materialize all immutable records + move the
    // dispatch to manual_reconcile in the same transaction.
    const tape = buildTape({
      sessionId: "s-dd-late-3", agentId: "main", turnIndex: 1, status: "completed",
      turnKey: "b".repeat(64), text: "迟到的真回复", createdAt: 1_783_950_200_000,
    });
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(CUSER, part.request, part.bytes, {
        dispatchId: d.dispatchId, attemptNo: 1,
      });
    }
    assert.equal((await backend.finalizeLosslessTurnTape(CUSER, tape.finalize)).applied, "finalized");
    const revisionAfter = BigInt((await pool.query<{ history_revision: string }>(
      "SELECT history_revision FROM client_sessions WHERE id = $1 AND user_id = $2",
      ["s-dd-late-3", CUSER],
    )).rows[0]!.history_revision);
    assert.equal(
      revisionAfter,
      revisionBefore + 2n,
      "Phase A removes the stale status and Phase B publishes the exact late truth",
    );
    assert.equal((await backend.finalizeLosslessTurnTape(CUSER, tape.finalize)).applied, "idempotent");
    const revisionAfterReplay = BigInt((await pool.query<{ history_revision: string }>(
      "SELECT history_revision FROM client_sessions WHERE id = $1 AND user_id = $2",
      ["s-dd-late-3", CUSER],
    )).rows[0]!.history_revision);
    assert.equal(revisionAfterReplay, revisionAfter, "幂等 replay 不得重复推进 revision");
    const row = await getDispatch(pool, d.dispatchId);
    assert.equal(row!.status, "manual_reconcile");
    assert.equal(row!.conflictReason, "late_tape");
    const after = await backend.getClientSession("s-dd-late-3", CUSER, { view: "timeline" });
    assert.ok(!after!.messages.some((m) => (m as MessageLike)._turnStatusRecord === true),
      "late truth removes the stale failure status from the browser timeline");
    const finalRecord = (after!.messages as MessageLike[]).find((m) => m.role === "assistant");
    assert.equal(finalRecord?.text, "迟到的真回复");
    assert.equal(finalRecord?._timelineRecord, true);
  });
  // OCV5-94 — the 30s reconcile sweep must not re-read whole tapes for turns it
  // already knows are not recoverable. Count full-payload reads through a proxy
  // pool; the cheap verdict path only touches one assistant record.
  function countingBackend(): { backend: PgSessionsBackend; fullReads: () => number } {
    let fullReads = 0;
    const isFullRead = (sql: string) =>
      /FROM client_session_turn_tape_records/i.test(sql) && /ORDER BY ordinal\s*$/i.test(sql) && !/LIMIT 1/i.test(sql);
    const wrapQuery = (query: (...a: unknown[]) => Promise<unknown>) =>
      async (...args: unknown[]) => {
        const first = args[0] as string | { text?: string } | undefined;
        const sql = typeof first === "string" ? first : first?.text ?? "";
        if (isFullRead(sql)) fullReads++;
        return query(...args);
      };
    const proxyPool = {
      query: wrapQuery((...args) => (pool.query as (...a: unknown[]) => Promise<unknown>)(...args)),
      connect: async () => {
        const client = await pool.connect();
        const query = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
        return new Proxy(client, {
          get(target, property, receiver) {
            if (property === "query") return wrapQuery(query);
            const value = Reflect.get(target, property, receiver) as unknown;
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    };
    return {
      backend: createPgSessionsBackend(proxyPool as unknown as Pool, { expectedGeneration: GENERATION }),
      fullReads: () => fullReads,
    };
  }

  maybe("Antigravity observation loss never creates a recovery job, including reconciliation", async () => {
    _resetAutomaticRecoveryReconcileSkipsForTest();
    const sessionId = "s-agy-observation-loss";
    const sourceClientMessageId = "cm-agy-observation-loss";
    const admitted = await backend.admitUserTurn(admitInput({
      sessionId, clientMessageId: sourceClientMessageId,
      billingRequestId: "brq-agy-observation-loss",
      message: { id: sourceClientMessageId, role: "user", text: "fixture write", ts: 1,
        _routing: { model: "gpt-5.6-sol", effortLevel: null, teamMode: false },
      } as MessageLike & { id: string },
    }));
    assert.ok(admitted.kind === "admitted");
    const dispatch = { dispatchId: admitted.dispatch.dispatchId, attemptNo: admitted.dispatch.attemptNo };
    const tape = buildTape({
      sessionId, agentId: "main", turnIndex: 1, status: "crashed",
      turnKey: "a".repeat(64), clientMessageId: sourceClientMessageId,
      text: "execution observation failed", thinkingText: "durable checkpoint",
      errorCode: "antigravity_start_observation_failed", createdAt: 1_783_950_100_000,
      usage: { inputTokens: 10, outputTokens: 1 },
    });
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(CUSER, part.request, part.bytes, dispatch);
    }
    assert.equal((await backend.finalizeLosslessTurnTape(CUSER, {
      ...tape.finalize, ...dispatch,
    })).applied, "finalized");
    const count = async () => (await pool.query(
      "SELECT 1 FROM turn_recovery_jobs WHERE user_id=$1 AND session_id=$2",
      [UID, sessionId],
    )).rowCount;
    assert.equal(await count(), 0, "finalize must not enqueue a recovery");
    const counting = countingBackend();
    assert.equal(await counting.backend.reconcileAutomaticRecoveryJobs(UID, 100), 0);
    assert.equal(await count(), 0, "reconciler must not recreate a suppressed recovery");
  });

  maybe("reconcile sweep skips full tape read for non-recoverable terminal error and remembers the verdict", async () => {
    _resetAutomaticRecoveryReconcileSkipsForTest();
    const sessionId = "s-dd-reconcile-cheap-terminal";
    const sourceClientMessageId = "cm-dd-reconcile-cheap-terminal";
    // USER_CANCELLED is never automatically recoverable — the negative verdict
    // depends only on the immutable tape.
    await seedRecoverableSource({
      sessionId,
      sourceClientMessageId,
      tapeStatus: "crashed",
      errorCode: "USER_CANCELLED",
    });
    const counting = countingBackend();
    assert.equal(await counting.backend.reconcileAutomaticRecoveryJobs(UID, 100), 0);
    assert.equal(counting.fullReads(), 0, "cheap verdict must not hydrate the tape body");
    const jobs = await pool.query(
      `SELECT 1 FROM turn_recovery_jobs WHERE user_id=$1 AND session_id=$2`,
      [UID, sessionId],
    );
    assert.equal(jobs.rowCount, 0);
    // Second sweep: remembered — not even the cheap probe runs.
    let probes = 0;
    const probing = createPgSessionsBackend({
      query: async (...args: unknown[]) => {
        const first = args[0] as string | { text?: string } | undefined;
        const sql = typeof first === "string" ? first : first?.text ?? "";
        if (/role='assistant'/i.test(sql)) probes++;
        return (pool.query as (...a: unknown[]) => Promise<unknown>)(...args);
      },
      connect: () => pool.connect(),
    } as unknown as Pool, { expectedGeneration: GENERATION });
    assert.equal(await probing.reconcileAutomaticRecoveryJobs(UID, 100), 0);
    assert.equal(probes, 0, "remembered verdict must short-circuit before any per-candidate SQL");
  });

  maybe("reconcile sweep still schedules recovery through the cheap gate and settles controls on the skip path", async () => {
    _resetAutomaticRecoveryReconcileSkipsForTest();
    const sessionId = "s-dd-reconcile-cheap-pass";
    const sourceClientMessageId = "cm-dd-reconcile-cheap-pass";
    await seedRecoverableSource({
      sessionId,
      sourceClientMessageId,
      tapeStatus: "crashed",
      errorCode: "upstream_failed",
      admitSource: true,
    });
    const counting = countingBackend();
    assert.equal(await counting.backend.reconcileAutomaticRecoveryJobs(UID, 100), 1);
    assert.equal(counting.fullReads(), 1, "recoverable candidate takes exactly one full read");
    const jobs = await pool.query<{ error_code: string }>(
      `SELECT error_code FROM turn_recovery_jobs WHERE user_id=$1 AND session_id=$2 AND source_client_message_id=$3`,
      [UID, sessionId, sourceClientMessageId],
    );
    assert.equal(jobs.rowCount, 1);
    assert.equal(jobs.rows[0]!.error_code, "upstream_failed");

    // Skip path must still run the durable settlement the finalize path would
    // run: a stop control of a non-recoverable turn goes terminal.
    const stopSession = "s-dd-reconcile-cheap-settle";
    const stopSource = "cm-dd-reconcile-cheap-settle";
    await seedRecoverableSource({
      sessionId: stopSession,
      sourceClientMessageId: stopSource,
      tapeStatus: "crashed",
      errorCode: "USER_CANCELLED",
    });
    await pool.query(
      `INSERT INTO turn_control_requests
         (control_id,user_id,session_id,root_client_message_id,kind,payload_json,status)
       VALUES ($1,$2,$3,$4,'stop','{}'::jsonb,'pending')`,
      [`ctl-${stopSource}`, UID, stopSession, stopSource],
    );
    assert.equal(await counting.backend.reconcileAutomaticRecoveryJobs(UID, 100), 0);
    const control = await pool.query<{ status: string }>(
      `SELECT status FROM turn_control_requests WHERE user_id=$1 AND session_id=$2 AND root_client_message_id=$3`,
      [UID, stopSession, stopSource],
    );
    assert.equal(control.rows[0]?.status, "terminal");
  });

});

// ── Direct immutable timeline + lazy tape paging ─────────────────────────────
function directTape(
  sessionId: string,
  turnKey: string,
  over: {
    text?: string;
    createdAt?: number;
    clientMessageId?: string;
    tools?: Array<Record<string, unknown>>;
    thinkingText?: string;
    thinkingSegments?: Array<{ index: number; text: string; ts: number; eventOrdinal?: number }>;
    runtimeEvents?: Array<{
      ordinal: number;
      observedAt: number;
      source: "ccb" | "codex-jsonrpc" | "gateway";
      payload: unknown;
    }>;
    agentGroups?: Array<Record<string, unknown>>;
    structuredBlocks?: Array<Record<string, unknown>>;
    assistantSegments?: Array<{ index: number; text: string; ts: number; eventOrdinal?: number }>;
    turnIndex?: number;
    status?: "completed" | "interrupted" | "crashed";
    errorCode?: string;
  } = {},
) {
  return buildTape({
    sessionId,
    agentId: "main",
    turnIndex: over.turnIndex ?? 1,
    status: over.status ?? "completed",
    turnKey,
    text: over.text ?? "最终回答",
    createdAt: over.createdAt ?? 1_783_944_000_000,
    usage: { inputTokens: 1, outputTokens: 2 },
    ...(over.errorCode !== undefined ? { errorCode: over.errorCode } : {}),
    ...(over.clientMessageId !== undefined ? { clientMessageId: over.clientMessageId } : {}),
    ...(over.tools !== undefined ? { tools: over.tools } : {}),
    ...(over.thinkingText !== undefined ? { thinkingText: over.thinkingText } : {}),
    ...(over.thinkingSegments !== undefined ? { thinkingSegments: over.thinkingSegments } : {}),
    ...(over.runtimeEvents !== undefined ? { runtimeEvents: over.runtimeEvents } : {}),
    ...(over.agentGroups !== undefined ? { agentGroups: over.agentGroups } : {}),
    ...(over.structuredBlocks !== undefined ? { structuredBlocks: over.structuredBlocks } : {}),
    ...(over.assistantSegments !== undefined ? { assistantSegments: over.assistantSegments } : {}),
  });
}

async function stageAndFinalize(userId: string, tape: ReturnType<typeof buildTape>): Promise<void> {
  for (const part of tape.parts) {
    await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
  }
  const result = await backend.finalizeLosslessTurnTape(userId, tape.finalize);
  assert.equal(result.applied, "finalized");
}

async function readDeferredRecord(
  sessionId: string,
  userId: string,
  tapeId: string,
  locator: MessageLike,
): Promise<MessageLike> {
  assert.equal(locator._payloadDeferred, true);
  assert.ok(typeof locator._recordOrdinal === "number");
  const payload = await backend.readTapeRecordPayload(
    sessionId,
    userId,
    tapeId,
    locator._recordOrdinal,
  );
  assert.ok(payload);
  return JSON.parse(payload.payload.toString("utf8")) as MessageLike;
}

function browserVisibleTimeline(messages: MessageLike[]): MessageLike[] {
  return messages.filter((message) =>
    message._timelineAuxiliary === undefined && message.role !== "runtime-event");
}

describe("turn_dispatches.trace_id (0323, OCV5-599)", () => {
  const UID = 9n;
  const TRACE_A = "a".repeat(32);
  const TRACE_B = "b".repeat(32);

  function admitInput(sessionId: string, clientMessageId: string, over: Record<string, unknown> = {}) {
    return {
      uid: UID,
      sessionUserId: "c:9",
      sessionId,
      clientMessageId,
      agentId: "main",
      model: "gpt-5.6-sol",
      requestHash: "t".repeat(64),
      billingRequestId: `brq-${clientMessageId}`,
      dispatchId: randomUUID(),
      ownerId: "conn-A",
      message: { id: clientMessageId, role: "user", text: "hi", ts: 1_783_950_000_000 } as MessageLike & { id: string },
      ...over,
    };
  }

  async function traceOf(dispatchId: string): Promise<string | null> {
    const r = await pool.query<{ trace_id: string | null }>(
      "SELECT trace_id FROM turn_dispatches WHERE dispatch_id = $1",
      [dispatchId],
    );
    assert.equal(r.rowCount, 1);
    return r.rows[0]!.trace_id;
  }

  maybe("admit writes the frame trace; a takeover moves the row to the new owner's trace", async () => {
    const first = await backend.admitUserTurn(admitInput("s-trace-1", "cm-trace-1", {
      traceId: TRACE_A,
      // Lease already expired, so the next admit of the same turn takes it over.
      now: Date.now() - 10 * 60_000,
    }));
    assert.equal(first.kind, "admitted");
    if (first.kind !== "admitted") return;
    assert.equal(await traceOf(first.dispatch.dispatchId), TRACE_A);

    const taken = await backend.admitUserTurn(admitInput("s-trace-1", "cm-trace-1", {
      traceId: TRACE_B,
      ownerId: "conn-B",
    }));
    assert.equal(taken.kind, "admitted");
    if (taken.kind !== "admitted") return;
    assert.equal(taken.takeover, true);
    assert.equal(taken.dispatch.dispatchId, first.dispatch.dispatchId);
    assert.equal(await traceOf(first.dispatch.dispatchId), TRACE_B);
    // The egress fallback lookup returns it.
    const byBilling = await getDispatchByBillingRequestId(pool, "brq-cm-trace-1");
    assert.equal(byBilling?.dispatchId, first.dispatch.dispatchId);
    assert.equal(byBilling?.traceId, TRACE_B);
  });

  maybe("admit without a trace stores NULL; the lane backfill sets it once and keeps it", async () => {
    const admitted = await backend.admitUserTurn(admitInput("s-trace-2", "cm-trace-2"));
    assert.equal(admitted.kind, "admitted");
    if (admitted.kind !== "admitted") return;
    const dispatchId = admitted.dispatch.dispatchId;
    assert.equal(await traceOf(dispatchId), null);
    assert.equal(await backfillDispatchTraceId(pool, { dispatchId, traceId: TRACE_A }), true);
    assert.equal(await traceOf(dispatchId), TRACE_A);
    assert.equal(await backfillDispatchTraceId(pool, { dispatchId, traceId: TRACE_B }), false);
    assert.equal(await traceOf(dispatchId), TRACE_A);
  });

  maybe("old binaries' turn_dispatches writes and reads still work after 0323", async () => {
    // Seed the session and its user row through the current code path.
    const seeded = await backend.admitUserTurn(admitInput("s-trace-3", "cm-trace-3-seed", { traceId: TRACE_A }));
    assert.equal(seeded.kind, "admitted");
    // Pre-0323 admit INSERT, verbatim (no trace_id column).
    const oldDispatchId = randomUUID();
    const past = new Date(Date.now() - 10 * 60_000);
    await pool.query(
      `INSERT INTO turn_dispatches
         (dispatch_id, user_id, session_id, client_message_id, agent_id, model,
          request_hash, billing_request_id, attempt_no, status,
          owner_id, lease_epoch, lease_until, anchor_seq, admitted_at, last_attempt_at,
          agent_container_id, runtime_kind)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,'admitted',$9,1,$10,$11,$12,$12,$13,$14)`,
      [oldDispatchId, UID.toString(), "s-trace-3", "cm-trace-3-old", "main", null, "t".repeat(64),
        "brq-cm-trace-3-old", "conn-old", past, null, past, null, null],
    );
    assert.equal(await traceOf(oldDispatchId), null);
    // Pre-0323 takeover UPDATE, verbatim: leaves trace_id alone.
    await backfillDispatchTraceId(pool, { dispatchId: oldDispatchId, traceId: TRACE_A });
    const took = await pool.query(
      `UPDATE turn_dispatches
          SET owner_id = $2, lease_epoch = lease_epoch + 1, lease_until = $3,
              last_attempt_at = $4
        WHERE dispatch_id = $1 AND lease_epoch = $5 AND status = 'admitted'`,
      [oldDispatchId, "conn-old-2", new Date(Date.now() + 60_000), new Date(), "1"],
    );
    assert.equal(took.rowCount, 1);
    assert.equal(await traceOf(oldDispatchId), TRACE_A);
    // The read path (unchanged column list) maps both rows.
    const read = await getDispatch(pool, oldDispatchId);
    assert.equal(read?.ownerId, "conn-old-2");
    assert.equal(read?.leaseEpoch, 2);
  });
});

describe("pgSessionsBackend direct turn timeline", () => {
  maybe("timeline keeps a late legacy cost patched only onto the finalized tape anchor", async () => {
    const sessionId = "s-direct-legacy-cost";
    const userId = "u-direct-legacy-cost";
    const requestId = "req-direct-legacy-cost";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = directTape(sessionId, "4".repeat(64), {
      text: "带晚到积分的最终回答",
    });
    await stageAndFinalize(userId, tape);
    const anchor = (
      await pool.query<{ billing_anchor_id: string }>(
        `SELECT billing_anchor_id FROM client_session_turn_tapes
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
        [sessionId, userId, tape.finalize.tapeId],
      )
    ).rows[0]!;
    await pool.query(
      `INSERT INTO server_authored_request_map
         (request_id,user_id,session_id,msg_id,written_at)
       VALUES ($1,$2,$3,$4,$5)`,
      [requestId, userId, sessionId, anchor.billing_anchor_id, Date.now()],
    );

    assert.deepEqual(
      await backend.appendCostCredits(requestId, userId, "386", sessionId),
      { applied: "patched" },
    );
    assert.equal(
      (await pool.query(
        "SELECT 1 FROM turn_tape_cost_components WHERE request_id=$1 AND user_id=$2",
        [requestId, userId],
      )).rowCount,
      0,
      "legacy request-map path intentionally has no exact turn component",
    );

    const timeline = await backend.getClientSession(sessionId, userId, { view: "timeline" });
    const answer = (timeline!.messages as MessageLike[]).find((message) =>
      message.role === "assistant" && message.text === "带晚到积分的最终回答"
    );
    assert.equal((answer?.usage as Record<string, unknown> | undefined)?.costCredits, "386");

    const page = await backend.readClientTimelinePage(sessionId, userId, null, 20);
    const pagedAnswer = page!.messages.find((message) =>
      message.role === "assistant" && message.text === "带晚到积分的最终回答"
    );
    assert.equal((pagedAnswer?.usage as Record<string, unknown> | undefined)?.costCredits, "386");
  });

  maybe("format-3 agent-group preserves escaped NUL without weakening format-2 guard", async () => {
    const previousBatching = process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING;
    process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING = "1";
    try {
      const sessionId = "s-agent-group-escaped-nul";
      const userId = "u-agent-group-escaped-nul";
      const exactChildText = "CHILD-BEFORE\u0000CHILD-AFTER";
      await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
      const tape = directTape(sessionId, "6".repeat(64), {
        text: "NUL child complete",
        agentGroups: [{
          runId: "dlg-nul",
          agentId: "reviewer",
          goal: "preserve exact child output",
          status: "ok",
          resultSummary: exactChildText,
          transcript: [{ kind: "text", text: exactChildText }],
          completedAt: 1_783_944_000_010,
        }],
      });
      for (const part of tape.parts) {
        await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
      }
      const formatBefore = (
        await pool.query<{ record_storage_format: number }>(
          `SELECT record_storage_format FROM client_session_turn_tapes
            WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
          [sessionId, userId, tape.finalize.tapeId],
        )
      ).rows[0]!.record_storage_format;
      assert.equal(formatBefore, 2);

      const legacyPayload = Buffer.from(JSON.stringify({
        id: "legacy-nul",
        role: "agent-group",
        text: exactChildText,
        engineBillings: [],
      }));
      await assert.rejects(
        pool.query(
          `INSERT INTO client_session_turn_tape_records
             (session_id,user_id,tape_id,msg_id,ordinal,role,ts,content_sha256,payload)
           VALUES ($1,$2,$3,'legacy-nul',999,'agent-group',1,$4,$5)`,
          [sessionId, userId, tape.finalize.tapeId, sha256(legacyPayload), legacyPayload],
        ),
        /unsupported Unicode escape sequence/,
      );

      await stageAndFinalize(userId, tape);
      const formatAfter = (
        await pool.query<{ record_storage_format: number }>(
          `SELECT record_storage_format FROM client_session_turn_tapes
            WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
          [sessionId, userId, tape.finalize.tapeId],
        )
      ).rows[0]!.record_storage_format;
      assert.equal(formatAfter, 3);
      const group = (
        await pool.query<{ raw: string }>(
          `SELECT convert_from(payload,'UTF8') AS raw
             FROM client_session_turn_tape_records
            WHERE session_id=$1 AND user_id=$2 AND tape_id=$3 AND role='agent-group'`,
          [sessionId, userId, tape.finalize.tapeId],
        )
      ).rows[0]!;
      assert.equal(JSON.parse(group.raw).resultSummary, exactChildText);
      assert.match(group.raw, /\\u0000/);
    } finally {
      if (previousBatching === undefined) {
        delete process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING;
      } else {
        process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING = previousBatching;
      }
    }
  });

  maybe("actual NUL finalizes and backfills PostgreSQL model sidecars without changing exact tape bytes", async () => {
    const sessionId = "s-direct-nul-model-sidecar";
    const userId = "u-direct-nul-model-sidecar";
    const exactToolOutput = "TOOL-BEFORE\u0000TOOL-AFTER";
    const exactAnswer = "ANSWER-BEFORE\u0000ANSWER-AFTER";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = directTape(sessionId, "0".repeat(64), {
      text: exactAnswer,
      tools: [{
        blockId: "nul-sidecar-tool",
        toolName: "Bash",
        inputJson: { command: "cat binary-output" },
        output: exactToolOutput,
        completed: true,
      }],
    });
    await stageAndFinalize(userId, tape);
    assert.equal(
      (await backend.finalizeLosslessTurnTape(userId, tape.finalize)).applied,
      "idempotent",
    );

    const assertSafeSidecars = async (): Promise<void> => {
      const rows = (
        await pool.query<{ role: string; semantic_text: string }>(
          `SELECT role,semantic_text
             FROM client_session_turn_tape_model_records
            WHERE session_id=$1 AND user_id=$2 AND tape_id=$3
            ORDER BY physical_ordinal,logical_ordinal`,
          [sessionId, userId, tape.finalize.tapeId],
        )
      ).rows;
      assert.deepEqual(rows.map((row) => row.role), ["tool", "assistant"]);
      assert.equal(rows.every((row) => !row.semantic_text.includes("\u0000")), true);
      assert.equal(rows.every((row) => row.semantic_text.includes("\\u0000")), true);
    };
    await assertSafeSidecars();

    const timeline = await backend.getClientSession(sessionId, userId, { view: "timeline" });
    const exactMessages = timeline?.messages as MessageLike[];
    assert.equal(exactMessages.find((message) => message.role === "tool")?.output, exactToolOutput);
    assert.equal(exactMessages.find((message) => message.role === "assistant")?.text, exactAnswer);

    const finite = await backend.getEngineContextMessages(sessionId, userId, {
      contextWindow: 2_000,
    });
    assert.deepEqual(finite?.map((message) => message.role), ["tool", "assistant"]);
    assert.equal(finite?.every((message) =>
      typeof message.text === "string" && !message.text.includes("\u0000")), true);
    assert.equal(finite?.every((message) =>
      typeof message.text === "string" && message.text.includes("\\u0000")), true);

    await pool.query(
      `DELETE FROM client_session_turn_tape_model_records
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
      [sessionId, userId, tape.finalize.tapeId],
    );
    await pool.query(
      `UPDATE client_session_turn_tape_records
          SET model_sidecar_complete=FALSE
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
      [sessionId, userId, tape.finalize.tapeId],
    );
    await pool.query(
      `UPDATE client_session_turn_tapes SET model_record_count=-1
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
      [sessionId, userId, tape.finalize.tapeId],
    );
    const rebuilt = await backend.getEngineContextMessages(sessionId, userId, {
      contextWindow: 2_000,
    });
    assert.deepEqual(rebuilt?.map((message) => message.role), ["tool", "assistant"]);
    assert.equal(rebuilt?.every((message) =>
      typeof message.text === "string" && !message.text.includes("\u0000")), true);
    assert.equal(rebuilt?.every((message) =>
      typeof message.text === "string" && message.text.includes("\\u0000")), true);
    await assertSafeSidecars();
  });

  maybe("CCB and Codex rebuilt history budget dense ASCII at their byte-level worst case", async () => {
    const sessionId = "s-direct-codex-history-safety";
    const userId = "u-direct-codex-history-safety";
    const exactTail = "CODEX-HISTORY-TAIL";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = directTape(sessionId, "9".repeat(64), {
      text: "final answer",
      tools: [{
        blockId: "dense-ascii-tool",
        toolName: "Bash",
        inputJson: { command: "cat dense.json" },
        output: `DENSE-HEAD-${"x".repeat(40_000)}-${exactTail}`,
        completed: true,
      }],
    });
    await stageAndFinalize(userId, tape);

    const ccb = await backend.getEngineContextMessages(sessionId, userId, {
      contextWindow: 40_000,
      engine: "ccb",
    });
    const codex = await backend.getEngineContextMessages(sessionId, userId, {
      contextWindow: 40_000,
      engine: "codex",
    });
    const ccbTool = String(ccb?.find((message) => message.role === "tool")?.text ?? "");
    const codexTool = String(codex?.find((message) => message.role === "tool")?.text ?? "");
    assert.equal(ccbTool, codexTool);
    assert.ok(codexTool.length < 40_000);
    assert.match(ccbTool, new RegExp(exactTail));
    assert.match(codexTool, new RegExp(exactTail));
    assert.equal(ccb?.at(-1)?.text, "final answer");
    assert.equal(codex?.at(-1)?.text, "final answer");
  });

  maybe("engine context hydrates real tape-backed tool, plan, goal and delegate facts", async () => {
    const sessionId = "s-direct-engine-semantic";
    const userId = "u-direct-engine-semantic";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = directTape(sessionId, "e".repeat(64), {
      text: "final answer after completed work",
      thinkingText: "private chain of thought",
      tools: [{
        blockId: "tool-semantic-1",
        toolName: "Bash",
        inputJson: { command: "cat result.txt" },
        output: "EXACT-TAPE-TOOL-RESULT",
        completed: true,
      }],
      agentGroups: [{
        runId: "delegate-semantic-1",
        agentId: "coder",
        goal: "review implementation",
        status: "ok",
        completedAt: 1_783_944_000_010,
        resultSummary: "EXACT-TAPE-DELEGATE-SUMMARY",
        transcript: [{ kind: "text", text: "EXACT-TAPE-DELEGATE-RESULT" }],
      }],
      structuredBlocks: [
        { kind: "plan", blockId: "plan-semantic", text: "release plan", steps: [{ step: "deploy", status: "completed" }] },
        { kind: "goal", blockId: "goal-semantic", objective: "ship exact history", status: "complete" },
      ],
    });
    await stageAndFinalize(userId, tape);

    const context = await backend.getEngineContextMessages(sessionId, userId);
    assert.ok(context);
    assert.deepEqual(
      context.map((message) => message.role),
      ["tool", "assistant", "goal", "plan", "agent-group"],
    );
    assert.equal(context.some((message) => message.role === "thinking"), false);
    assert.equal(context.find((message) => message.role === "tool")?.output, "EXACT-TAPE-TOOL-RESULT");
    assert.equal(
      (context.find((message) => message.role === "agent-group")?.childBlocks as Array<{ text?: string }>)[0]?.text,
      "EXACT-TAPE-DELEGATE-RESULT",
    );
  });

  maybe("finite engine context lazily rebuilds predecessor model rows in bounded batches", async () => {
    const sessionId = "s-direct-engine-predecessor";
    const userId = "u-direct-engine-predecessor";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = directTape(sessionId, "d".repeat(64), {
      text: "predecessor final answer",
      tools: [{
        blockId: "predecessor-tool",
        toolName: "Bash",
        inputJson: { command: "printf exact" },
        output: "PREDECESSOR-EXACT-TOOL-OUTPUT",
        completed: true,
      }],
    });
    await stageAndFinalize(userId, tape);
    await pool.query(
      `DELETE FROM client_session_turn_tape_model_records
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
      [sessionId, userId, tape.finalize.tapeId],
    );
    await pool.query(
      `UPDATE client_session_turn_tape_records
          SET model_sidecar_complete=FALSE
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
      [sessionId, userId, tape.finalize.tapeId],
    );
    await pool.query(
      `UPDATE client_session_turn_tapes SET model_record_count=-1
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
      [sessionId, userId, tape.finalize.tapeId],
    );

    const context = await backend.getEngineContextMessages(sessionId, userId, {
      contextWindow: 2_000,
    });
    assert.ok(context);
    assert.deepEqual(context.map((message) => message.role), ["tool", "assistant"]);
    assert.match(String(context[0]?.text), /PREDECESSOR-EXACT-TOOL-OUTPUT/);
    assert.equal(context[1]?.text, "predecessor final answer");
    const state = (
      await pool.query<{
        model_record_count: number;
        incomplete: string;
        sidecars: string;
      }>(
        `SELECT t.model_record_count,
                (SELECT COUNT(*)::text FROM client_session_turn_tape_records r
                  WHERE r.session_id=t.session_id AND r.user_id=t.user_id AND r.tape_id=t.tape_id
                    AND r.model_sidecar_complete=FALSE) AS incomplete,
                (SELECT COUNT(*)::text FROM client_session_turn_tape_model_records m
                  WHERE m.session_id=t.session_id AND m.user_id=t.user_id AND m.tape_id=t.tape_id)
                  AS sidecars
           FROM client_session_turn_tapes t
          WHERE t.session_id=$1 AND t.user_id=$2 AND t.tape_id=$3`,
        [sessionId, userId, tape.finalize.tapeId],
      )
    ).rows[0]!;
    assert.equal(state.incomplete, "0");
    assert.equal(state.model_record_count, Number(state.sidecars));
  });

  maybe("0176 is metadata-only for the large record table and tolerates legal escaped NUL history", async () => {
    assert.deepEqual(migration0176EscapedNulBackfill, {
      physical_record_count: 0,
      logical_record_count: 0,
      record_payload_bytes: "0",
    });
    const sql = await readFile(MIGRATION_0176, { encoding: "utf8" });
    assert.doesNotMatch(sql, /FROM\s+client_session_turn_tape_records/i);
  });

  maybe("engine context reads archive plus hot narrative with no fixed row ceiling", async () => {
    const sessionId = "s-engine-context-complete-history";
    const userId = "u-engine-context-complete-history";
    const archived = Array.from({ length: 60 }, (_, index) => ({
      id: `archive-${index + 1}`,
      role: index % 2 === 0 ? "user" : "assistant",
      text: `archived narrative ${index + 1}`,
      _seq: index + 1,
    }));
    const hot = Array.from({ length: 25 }, (_, index) => ({
      id: `hot-${index + 61}`,
      role: index % 2 === 0 ? "user" : "assistant",
      text: `hot narrative ${index + 61}`,
      _seq: index + 61,
    }));
    await pool.query(
      `INSERT INTO client_sessions
         (id,user_id,agent_id,title,pinned,created_at,last_at,messages,message_count,
          updated_at,next_seq,archived_through_seq,archived_count)
       VALUES ($1,$2,'main','long context',0,1,85,$3,85,85,86,60,60)`,
      [sessionId, userId, JSON.stringify(hot)],
    );
    await pool.query(
      `INSERT INTO client_session_archive_chunks
         (session_id,user_id,first_seq,last_seq,message_count,messages,created_at)
       VALUES ($1,$2,1,60,60,$3,1)`,
      [sessionId, userId, JSON.stringify(archived)],
    );

    const context = await backend.getEngineContextMessages(sessionId, userId);
    assert.ok(context);
    assert.equal(context.length, 85);
    assert.equal(context[0]?.id, "archive-1");
    assert.equal(context[59]?.id, "archive-60");
    assert.equal(context.at(-1)?.id, "hot-85");
  });

  maybe("0176 leaves legacy tables inert so the predecessor remains runnable during rollout", async () => {
    const tables = await pool.query<{ chat: string | null; failures: string | null }>(
      `SELECT to_regclass('tape_chat_projection')::text AS chat,
              to_regclass('turn_dispatch_error_projections')::text AS failures`,
    );
    assert.deepEqual(tables.rows[0], {
      chat: "tape_chat_projection",
      failures: "turn_dispatch_error_projections",
    });
  });

  maybe("a predecessor finalizer racing 0176 is readable even when new header counters remain zero", async () => {
    const sessionId = "s-direct-migration-race";
    const userId = "u-direct-migration-race";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = directTape(sessionId, "6".repeat(64), {
      clientMessageId: "cm-migration-race",
      thinkingText: "race thinking",
      text: "race final exact",
    });
    await stageAndFinalize(userId, tape);
    await pool.query(
      `UPDATE client_session_turn_tapes
          SET physical_record_count=0, logical_record_count=0, record_payload_bytes=0
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
      [sessionId, userId, tape.finalize.tapeId],
    );

    const timeline = await backend.getClientSession(sessionId, userId, { view: "timeline" });
    assert.ok(timeline);
    const raceFinal = (timeline.messages as MessageLike[]).find(
      (message) => message.role === "assistant",
    );
    assert.equal(raceFinal?.text, "race final exact");
    assert.equal((timeline.messages as MessageLike[]).find(
      (message) => message.role === "thinking")?.text, "race thinking");
    assert.equal((timeline.messages as MessageLike[]).some(
      (message) => message._turnTapeProcess === true), false);
    assert.equal(
      await backend.hasCompletedClientTurn(sessionId, userId, "cm-migration-race"),
      true,
    );
  });

  maybe("unified timeline returns every latest semantic record directly and pages older physical units exactly once", async () => {
    const sessionId = "s-direct-timeline-truth";
    const userId = "u-direct-timeline-truth";
    const turnKey = "1".repeat(64);
    await backend.upsertClientSession(mkSession({
      id: sessionId,
      userId,
      messages: [{ id: "cm-direct-truth", role: "user", text: "继续", ts: 1_783_943_999_999 }],
    }));
    const tape = directTape(sessionId, turnKey, {
      clientMessageId: "cm-direct-truth",
      thinkingText: "逐步分析真实内容",
      thinkingSegments: [{
        index: 0,
        text: "逐步分析真实内容",
        ts: 1_783_944_000_000,
        eventOrdinal: 1,
      }],
      tools: [{
        blockId: "tool-truth",
        toolName: "Bash",
        inputJson: { command: "printf truth" },
        output: "真实工具输出",
        completed: true,
        eventOrdinal: 2,
      }],
      runtimeEvents: [{
        ordinal: 7,
        observedAt: 1_783_944_000_001,
        source: "gateway",
        payload: { type: "progress", exact: "真实运行事件" },
      }],
      text: "这是 Agent 的真实最终回答",
    });
    await stageAndFinalize(userId, tape);

    const timeline = await backend.getClientSession(sessionId, userId, { view: "timeline" });
    assert.ok(timeline);
    const initial = timeline.messages as MessageLike[];
    const initialVisible = browserVisibleTimeline(initial);
    assert.deepEqual(initialVisible.map((message) => message.role), [
      "user", "thinking", "tool", "assistant",
    ]);
    assert.equal(initialVisible.find((message) => message.role === "thinking")?.text, "逐步分析真实内容");
    assert.equal(initialVisible.find((message) => message.role === "tool")?.text, "真实工具输出");
    assert.equal(initialVisible.find((message) => message.role === "assistant")?.text, "这是 Agent 的真实最终回答");
    assert.equal(initial.some((message) => message.role === "runtime-event"), false,
      "transport/audit envelopes never enter the browser timeline");
    assert.equal(initial.some((message) => message._turnTapeProcess === true), false);
    assert.ok(initial.every((message) => message._timelineRecord === true));

    let cursor: ClientTimelineCursor | null = null;
    let hasMore = true;
    const traversed: MessageLike[] = [];
    while (hasMore) {
      const one = await backend.readClientTimelinePage(sessionId, userId, cursor, 2);
      assert.ok(one);
      traversed.unshift(...one.messages);
      cursor = one.nextCursor;
      hasMore = one.hasMore;
      assert.equal(hasMore, cursor !== null);
    }
    assert.deepEqual(browserVisibleTimeline(traversed).map((message) => message.role), [
      "user", "thinking", "tool", "assistant",
    ]);
    const visibleUnitKeys = browserVisibleTimeline(traversed).map((message) => message._timelineUnitKey);
    assert.equal(new Set(visibleUnitKeys).size, visibleUnitKeys.length);

    const page = await backend.listTurnTapeRecords(
      sessionId, userId, tape.finalize.tapeId, 0, 200,
    );
    assert.ok(page);
    assert.equal(page.nextCursor, null);
    assert.equal(page.total, 3);
    assert.deepEqual(page.records.map((message) => message.role), ["thinking", "tool", "runtime-event"]);
    assert.equal(page.records.find((message) => message.role === "tool")?.text, "真实工具输出");
    assert.equal(page.records.some((message) => message._runtimeEvent !== undefined), true);

    const exact = await backend.getClientSession(sessionId, userId);
    assert.ok(exact);
    assert.equal((exact.messages as MessageLike[]).some(
      (message) => (message._runtimeEvent as { exact?: string } | undefined)?.exact === "真实运行事件",
    ), true, "opaque audit evidence remains server-side");
  });

  maybe("initial unified timeline keeps intermediate assistant, tool and final records in exact process order", async () => {
    const sessionId = "s-direct-final-anchor-only";
    const userId = "u-direct-final-anchor-only";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = directTape(sessionId, "5".repeat(64), {
      text: "中间说明最终结论",
      assistantSegments: [
        { index: 0, text: "中间说明", ts: 1_783_944_000_001, eventOrdinal: 1 },
        { index: 1, text: "最终结论", ts: 1_783_944_000_003, eventOrdinal: 3 },
      ],
      tools: [{
        blockId: "between-segments",
        toolName: "Bash",
        inputJson: { command: "printf between" },
        output: "between output",
        completed: true,
        arrivedAt: 1_783_944_000_002,
        eventOrdinal: 2,
      }],
    });
    await stageAndFinalize(userId, tape);

    const timeline = await backend.getClientSession(sessionId, userId, { view: "timeline" });
    assert.ok(timeline);
    const visible = browserVisibleTimeline(timeline.messages as MessageLike[]);
    assert.deepEqual(visible.map(
      (message) => [message.role, message.text]), [
      ["assistant", "中间说明"],
      ["tool", "between output"],
      ["assistant", "最终结论"],
    ]);
    assert.equal((timeline.messages as MessageLike[]).some(
      (message) => message._payloadDeferred === true || message._turnTapeProcess === true), false);

    const page = await backend.listTurnTapeRecords(
      sessionId, userId, tape.finalize.tapeId, 0, 200,
    );
    assert.ok(page);
    assert.deepEqual(page.records.map((message) => [message.role, message.text]), [
      ["assistant", "中间说明"],
      ["tool", "between output"],
    ]);
    assert.equal(page.records.some((message) => message.text === "最终结论"), false,
      "the compatibility per-tape endpoint still excludes only its separately rendered billing anchor");
  });

  maybe("unified timeline hides only a recovered API Error attempt and preserves its immutable audit rows", async () => {
    const sessionId = "s-direct-recovered-api-error";
    const userId = "u-direct-recovered-api-error";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const recoveredError = 'API Error: 429 {"error":{"code":"RATE_LIMITED"}}';
    const tape = directTape(sessionId, "9".repeat(64), {
      text: `${recoveredError}重试后的完整回答`,
      assistantSegments: [
        { index: 0, text: recoveredError, ts: 1_783_944_000_001, eventOrdinal: 1 },
        { index: 1, text: "重试后的完整回答", ts: 1_783_944_000_002, eventOrdinal: 2 },
      ],
    });
    await stageAndFinalize(userId, tape);

    const timeline = await backend.getClientSession(sessionId, userId, { view: "timeline" });
    assert.ok(timeline);
    assert.deepEqual(browserVisibleTimeline(timeline.messages as MessageLike[]).map(
      (message) => [message.role, message.text]), [
      ["assistant", "重试后的完整回答"],
    ]);
    const singleUnitPage = await backend.readClientTimelinePage(sessionId, userId, null, 1);
    assert.ok(singleUnitPage);
    assert.deepEqual(browserVisibleTimeline(singleUnitPage.messages).map(
      (message) => [message.role, message.text]), [["assistant", "重试后的完整回答"]]);
    assert.equal(singleUnitPage.hasMore, false,
      "the hidden failed attempt must not consume a pagination slot or cursor");

    const rawRows = (await pool.query<{ ordinal: number; semantic_text: string }>(
      `SELECT r.ordinal,m.semantic_text
         FROM client_session_turn_tape_records r
         JOIN client_session_turn_tape_model_records m
           ON m.session_id=r.session_id AND m.user_id=r.user_id AND m.tape_id=r.tape_id
          AND m.physical_ordinal=r.ordinal AND m.role='assistant'
        WHERE r.session_id=$1 AND r.user_id=$2 AND r.tape_id=$3
        ORDER BY r.ordinal`,
      [sessionId, userId, tape.finalize.tapeId],
    )).rows;
    assert.deepEqual(rawRows.map((row) => row.semantic_text), [
      recoveredError,
      "重试后的完整回答",
    ], "projection filtering must not delete or rewrite exact audit/model evidence");

    const exhaustedSessionId = "s-direct-exhausted-api-error";
    const exhaustedUserId = "u-direct-exhausted-api-error";
    await backend.upsertClientSession(mkSession({ id: exhaustedSessionId, userId: exhaustedUserId }));
    const exhaustedErrors = [
      'API Error: 502 {"error":{"code":"UPSTREAM_ERROR"},"request_id":"attempt-1"}',
      'API Error: 502 {"error":{"code":"UPSTREAM_ERROR"},"request_id":"attempt-2"}',
      'API Error: 502 {"error":{"code":"UPSTREAM_ERROR"},"request_id":"terminal"}',
    ];
    const exhausted = directTape(exhaustedSessionId, "8".repeat(64), {
      text: exhaustedErrors.join(""),
      status: "crashed",
      errorCode: "upstream_failed",
      assistantSegments: exhaustedErrors.map((text, index) => ({
        index,
        text,
        ts: 1_783_944_010_001 + index,
        eventOrdinal: index + 1,
      })),
    });
    await stageAndFinalize(exhaustedUserId, exhausted);
    const exhaustedTimeline = await backend.getClientSession(
      exhaustedSessionId, exhaustedUserId, { view: "timeline" },
    );
    assert.ok(exhaustedTimeline);
    assert.deepEqual(browserVisibleTimeline(exhaustedTimeline.messages as MessageLike[]).filter(
      (message) => message.role === "assistant").map((message) => message.text),
    [exhaustedErrors.at(-1)],
    "only the terminal API Error remains available to the structured error surface");
    const terminalVisible = browserVisibleTimeline(
      exhaustedTimeline.messages as MessageLike[],
    ).find((message) => message.role === "assistant");
    assert.equal(terminalVisible?._errorCode, "upstream_failed");
    const exhaustedRaw = await pool.query<{ semantic_text: string }>(
      `SELECT semantic_text FROM client_session_turn_tape_model_records
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3 AND role='assistant'
        ORDER BY physical_ordinal`,
      [exhaustedSessionId, exhaustedUserId, exhausted.finalize.tapeId],
    );
    assert.deepEqual(exhaustedRaw.rows.map((row) => row.semantic_text), exhaustedErrors,
      "all failed attempts remain immutable audit evidence");
  });

  maybe("transport-only continuation rows never consume logical page slots or hide the real final answer", async () => {
    const sessionId = "s-direct-runtime-flood";
    const userId = "u-direct-runtime-flood";
    const originalTurnKey = "2".repeat(64);
    const continuationTurnKey = "3".repeat(64);
    await backend.upsertClientSession(mkSession({
      id: sessionId,
      userId,
      messages: [{ id: "cm-runtime-flood", role: "user", text: "给我最终结果", ts: 1_783_944_100_000 }],
    }));
    await stageAndFinalize(userId, directTape(sessionId, originalTurnKey, {
      clientMessageId: "cm-runtime-flood",
      text: "不会被运行事件挤走的真实最终回答",
      createdAt: 1_783_944_100_001,
    }));

    const previousBatching = process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING;
    process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING = "0";
    const continuation = buildTape({
      sessionId,
      agentId: "tail_runtime_flood",
      turnIndex: 2,
      status: "completed",
      turnKey: continuationTurnKey,
      continuationOfTurnKey: originalTurnKey,
      text: "",
      createdAt: 1_783_944_100_100,
      runtimeEvents: Array.from({ length: 230 }, (_, index) => ({
        ordinal: index + 1,
        observedAt: 1_783_944_100_100 + index,
        source: "gateway",
        payload: { type: "progress", index },
      })),
    });
    try {
      await stageAndFinalize(userId, continuation);
    } finally {
      if (previousBatching === undefined) delete process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING;
      else process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING = previousBatching;
    }

    const physical = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
         FROM client_session_turn_tape_records
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3 AND role='runtime-event'`,
      [sessionId, userId, continuation.finalize.tapeId],
    );
    assert.equal(physical.rows[0]!.count, "230", "fixture must exceed the 200-row transport quantum");

    const page = await backend.readClientTimelinePage(sessionId, userId, null, 2);
    assert.ok(page);
    const visible = browserVisibleTimeline(page.messages);
    assert.deepEqual(visible.map((message) => [message.role, message.text]), [
      ["user", "给我最终结果"],
      ["assistant", "不会被运行事件挤走的真实最终回答"],
    ]);
    assert.equal(page.messages.some((message) => message.role === "runtime-event"), false);
    assert.equal(page.hasMore, false);
    assert.equal(page.nextCursor, null);
  });

  maybe("user tape API preserves future Agent fields while stripping only known private runtime data", async () => {
    const sessionId = "s-direct-security-boundary";
    const userId = "u-direct-security-boundary";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = directTape(sessionId, "8".repeat(64), {
      text: "安全边界后的完整回答",
      runtimeEvents: [
        {
          ordinal: 1,
          observedAt: 1_783_944_000_001,
          source: "codex-jsonrpc",
          payload: {
            type: "thread/started",
            params: {
              rateLimits: { credits: { balance: "BALANCE_SECRET" }, planType: "PLAN_SECRET" },
              threadSettings: { collaborationMode: { settings: { developer_instructions: "DEV_SECRET" } } },
              cwd: "/INTERNAL/CWD/SECRET",
              apiKeySource: "API_KEY_SOURCE_SECRET",
              plugins: ["PLUGIN_SECRET"],
              mcp_servers: ["MCP_SECRET"],
              signature: "THINKING_SIGNATURE_SECRET",
            },
          },
        },
        {
          ordinal: 2,
          observedAt: 1_783_944_000_002,
          source: "gateway",
          payload: {
            type: "system",
            subtype: "bash_output_tail",
            tool_use_id: "bash-safe",
            tail: "SAFE_EXACT_BASH_TAIL",
            total_bytes: 20,
            truncated_head: false,
            cwd: "/MUST/NOT/LEAK",
          },
        },
      ],
      agentGroups: [{
        runId: "dlg-security",
        agentId: "reviewer",
        goal: "完整审查",
        status: "ok",
        resultSummary: "CHILD_EXACT_RESULT",
        transcript: [{
          kind: "text",
          text: "CHILD_EXACT_TRANSCRIPT",
          _nestedDelegateRuntimeEvents: [{ payload: { developer_instructions: "NESTED_DEV_SECRET" } }],
        }, {
          kind: "future_widget",
          futureField: { exact: "FUTURE_CHILD_FIELD" },
        }],
        runtimeEvents: [{
          ordinal: 3,
          observedAt: 1_783_944_000_003,
          source: "codex-jsonrpc",
          payload: { cwd: "/CHILD/CWD/SECRET", skills: ["CHILD_SKILL_SECRET"] },
        }],
        completedAt: 1_783_944_000_004,
      }],
    });
    await stageAndFinalize(userId, tape);

    const page = await backend.listTurnTapeRecords(sessionId, userId, tape.finalize.tapeId, 0, 200);
    assert.ok(page);
    const timeline = await backend.getClientSession(sessionId, userId, { view: "timeline" });
    assert.ok(timeline);
    const final = (timeline.messages as MessageLike[]).find(
      (message) => message.role === "assistant",
    );
    assert.ok(final);
    const wire = JSON.stringify({ page, final });
    for (const secret of [
      "BALANCE_SECRET", "PLAN_SECRET", "DEV_SECRET", "/INTERNAL/CWD/SECRET",
      "API_KEY_SOURCE_SECRET", "PLUGIN_SECRET", "MCP_SECRET", "THINKING_SIGNATURE_SECRET",
      "/MUST/NOT/LEAK", "NESTED_DEV_SECRET", "/CHILD/CWD/SECRET", "CHILD_SKILL_SECRET",
    ]) assert.equal(wire.includes(secret), false, `${secret} must stay server-side`);
    assert.match(wire, /SAFE_EXACT_BASH_TAIL/);
    assert.match(wire, /CHILD_EXACT_RESULT/);
    assert.match(wire, /CHILD_EXACT_TRANSCRIPT/);
    assert.match(wire, /FUTURE_CHILD_FIELD/);
    assert.match(wire, /安全边界后的完整回答/);
    assert.equal(page.records.filter((message) => message.role === "runtime-event").length, 2);

    const rawRows = await pool.query<{ ordinal: number; role: string; raw: string }>(
      `SELECT ordinal, role, convert_from(payload, 'UTF8') AS raw
         FROM client_session_turn_tape_records
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3
        ORDER BY ordinal`,
      [sessionId, userId, tape.finalize.tapeId],
    );
    assert.equal(rawRows.rows.some((row) => row.raw.includes("DEV_SECRET")), true);
    const opaqueRuntime = rawRows.rows.find((row) => row.raw.includes("BALANCE_SECRET"));
    assert.ok(opaqueRuntime);
    const safeRuntime = await backend.readTapeRecordPayload(
      sessionId, userId, tape.finalize.tapeId, opaqueRuntime.ordinal,
    );
    assert.ok(safeRuntime);
    assert.match(safeRuntime.payload.toString("utf8"), /thread\/started/);
    assert.doesNotMatch(safeRuntime.payload.toString("utf8"), /BALANCE_SECRET|DEV_SECRET|INTERNAL\/CWD/);

    const groupRow = rawRows.rows.find((row) => row.role === "agent-group");
    assert.ok(groupRow);
    const groupPayload = await backend.readTapeRecordPayload(
      sessionId, userId, tape.finalize.tapeId, groupRow.ordinal,
    );
    assert.ok(groupPayload);
    const safeGroup = groupPayload.payload.toString("utf8");
    assert.match(safeGroup, /CHILD_EXACT_TRANSCRIPT/);
    assert.doesNotMatch(safeGroup, /NESTED_DEV_SECRET|CHILD_SKILL_SECRET|CHILD\/CWD/);
  });

  maybe("batched runtime payload remains fully visible after private fields are stripped", async () => {
    const previousBatching = process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING;
    process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING = "1";
    try {
      const sessionId = "s-direct-runtime-batch-security";
      const userId = "u-direct-runtime-batch-security";
      await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
      const runtimeEvents = Array.from({ length: 4 }, (_, index) => ({
        ordinal: index,
        observedAt: 1_783_944_100_000 + index,
        source: "codex-jsonrpc" as const,
        payload: { type: "opaque", params: { developer_instructions: `BATCH_SECRET_${index}` } },
      }));
      const tape = directTape(sessionId, "7".repeat(64), { runtimeEvents, text: "batch complete" });
      await stageAndFinalize(userId, tape);
      const batch = (
        await pool.query<{ ordinal: number }>(
          `SELECT ordinal FROM client_session_turn_tape_records
            WHERE session_id=$1 AND user_id=$2 AND tape_id=$3 AND msg_id LIKE '%-runtime-batch-%'`,
          [sessionId, userId, tape.finalize.tapeId],
        )
      ).rows[0];
      assert.ok(batch);
      const page = await backend.listTurnTapeRecords(sessionId, userId, tape.finalize.tapeId, 0, 200);
      assert.ok(page);
      assert.doesNotMatch(JSON.stringify(page), /BATCH_SECRET_/);
      assert.equal(page.records.filter((message) => message.role === "runtime-event").length, 4);
      const payload = await backend.readTapeRecordPayload(
        sessionId, userId, tape.finalize.tapeId, batch.ordinal,
      );
      assert.ok(payload);
      assert.doesNotMatch(payload.payload.toString("utf8"), /BATCH_SECRET_/);
    } finally {
      if (previousBatching === undefined) Reflect.deleteProperty(process.env, "LOSSLESS_TURN_TAPE_RUNTIME_BATCHING");
      else process.env.LOSSLESS_TURN_TAPE_RUNTIME_BATCHING = previousBatching;
    }
  });

  maybe("legacy rolling per-record refs hydrate exactly in hot and archive history", async () => {
    const sessionId = "s-direct-rolling-ref";
    const userId = "u-direct-rolling-ref";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = directTape(sessionId, "9".repeat(64), { text: "legacy rolling truth" });
    await stageAndFinalize(userId, tape);
    const record = (
      await pool.query<{ msg_id: string; content_sha256: string }>(
        `SELECT msg_id, content_sha256
           FROM client_session_turn_tape_records
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3 AND role='assistant'`,
        [sessionId, userId, tape.finalize.tapeId],
      )
    ).rows[0];
    assert.ok(record);
    const rollingRef: MessageLike = {
      id: "legacy-rolling-ref",
      role: "assistant",
      text: "",
      _seq: 1,
      _turnTapeId: tape.finalize.tapeId,
      _turnTapeMsgId: record.msg_id,
      // Legacy rolling refs carry the per-record hash in this field.
      _turnTapeSha256: record.content_sha256,
    };
    await pool.query(
      `UPDATE client_sessions
          SET messages=$3, message_count=1, next_seq=2,
              archived_through_seq=0, archived_count=0
        WHERE id=$1 AND user_id=$2`,
      [sessionId, userId, JSON.stringify([rollingRef])],
    );

    const hot = await backend.getClientSession(sessionId, userId, { view: "timeline" });
    assert.equal((hot?.messages as MessageLike[])[0]?.text, "legacy rolling truth");

    await pool.query(
      `UPDATE client_sessions
          SET messages='[]', archived_through_seq=1, archived_count=1
        WHERE id=$1 AND user_id=$2`,
      [sessionId, userId],
    );
    await pool.query(
      `INSERT INTO client_session_archive_chunks
         (session_id,user_id,first_seq,last_seq,message_count,messages,created_at)
       VALUES ($1,$2,1,1,1,$3,1)`,
      [sessionId, userId, JSON.stringify([rollingRef])],
    );
    const archived = await backend.readArchivedMessages(
      sessionId, userId, 0, 20, { view: "timeline" },
    );
    assert.equal(archived.messages[0]?.text, "legacy rolling truth");

    const corruptRef = { ...rollingRef, _turnTapeSha256: "f".repeat(64) };
    await pool.query(
      `UPDATE client_session_archive_chunks SET messages=$3
        WHERE session_id=$1 AND user_id=$2`,
      [sessionId, userId, JSON.stringify([corruptRef])],
    );
    await assert.rejects(
      backend.readArchivedMessages(sessionId, userId, 0, 20, { view: "timeline" }),
      /record hash mismatch/,
    );
  });

  maybe("more than 512 physical records page to completion without a total cap, sentinel, or replacement", async () => {
    const sessionId = "s-direct-many-records";
    const userId = "u-direct-many-records";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tools = Array.from({ length: 530 }, (_, index) => ({
      blockId: `bulk-${index}`,
      toolName: "Bash",
      inputJson: { command: `printf ${index}` },
      output: `真实输出-${index}`,
      completed: true,
    }));
    const tape = directTape(sessionId, "2".repeat(64), { tools, text: "全部过程完成" });
    await stageAndFinalize(userId, tape);

    let cursor = 0;
    const records: MessageLike[] = [];
    const pageSizes: number[] = [];
    for (;;) {
      const page = await backend.listTurnTapeRecords(
        sessionId, userId, tape.finalize.tapeId, cursor, 10_000,
      );
      assert.ok(page);
      assert.equal(page.total, 530);
      pageSizes.push(page.records.length);
      records.push(...page.records);
      if (page.nextCursor === null) break;
      assert.ok(page.nextCursor > cursor);
      cursor = page.nextCursor;
    }

    assert.deepEqual(pageSizes, [200, 200, 130], "the server uses bounded page quanta, not a total cap");
    assert.equal(records.length, 530);
    assert.equal(new Set(records.map((message) => message.id)).size, 530);
    assert.equal(records.filter((message) => message.role === "tool").length, 530);
    assert.equal(records.some((message) => message._payloadDeferred === true), false);
    assert.equal(records.some((message) => message._projectionTruncated === true), false);
    assert.equal(records.some((message) => message._tapeCollapsed === true), false);

    let reverseBefore: number | null = null;
    const reverseRecords: MessageLike[] = [];
    const reversePageSizes: number[] = [];
    for (;;) {
      const page = await backend.listTurnTapeRecords(
        sessionId, userId, tape.finalize.tapeId, 0, 10_000, reverseBefore,
      );
      assert.ok(page);
      assert.equal(page.total, 530);
      reversePageSizes.push(page.records.length);
      reverseRecords.unshift(...page.records);
      if (page.nextCursor === null) break;
      if (reverseBefore !== null) assert.ok(page.nextCursor < reverseBefore);
      reverseBefore = page.nextCursor;
    }
    assert.deepEqual(reversePageSizes, [200, 200, 130]);
    assert.deepEqual(
      reverseRecords.map((message) => message.id),
      records.map((message) => message.id),
      "tail-first pages restore every real record without loss, duplication, or replacement",
    );

    const timeline = await backend.getClientSession(sessionId, userId, { view: "timeline" });
    const initial = timeline!.messages as MessageLike[];
    const initialVisible = browserVisibleTimeline(initial);
    assert.equal(initialVisible.length, 100, "initial selection is one bounded newest logical-record page");
    assert.equal(initialVisible.at(-1)?.role, "assistant");
    assert.equal(initialVisible.at(-1)?.text, "全部过程完成");
    assert.equal(initial.some((message) => message._turnTapeProcess === true), false);
    assert.equal(timeline!.timelineHasMore, true);

    let timelineCursor: ClientTimelineCursor | null = null;
    let timelineHasMore = true;
    const allTimeline: MessageLike[] = [];
    while (timelineHasMore) {
      const timelinePage = await backend.readClientTimelinePage(
        sessionId, userId, timelineCursor, 200,
      );
      assert.ok(timelinePage);
      allTimeline.unshift(...timelinePage.messages);
      timelineCursor = timelinePage.nextCursor;
      timelineHasMore = timelinePage.hasMore;
    }
    const allVisibleTimeline = browserVisibleTimeline(allTimeline);
    assert.equal(allVisibleTimeline.length, 531);
    assert.equal(new Set(allVisibleTimeline.map((message) => message._timelineUnitKey)).size, 531);
    assert.equal(allVisibleTimeline.filter((message) => message.role === "tool").length, 530);
    assert.equal(allVisibleTimeline.at(-1)?.text, "全部过程完成");
  });

  maybe("an oversized physical record streams its exact post-redaction JSON bytes with no content ceiling", async () => {
    const sessionId = "s-direct-large-record";
    const userId = "u-direct-large-record";
    const hugeOutput = "0123456789abcdef".repeat(90_000);
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = directTape(sessionId, "3".repeat(64), {
      tools: [{
        blockId: "large-tool",
        toolName: "Bash",
        inputJson: { command: "produce-large-output" },
        output: hugeOutput,
        completed: true,
      }],
      text: "large record complete",
    });
    await stageAndFinalize(userId, tape);

    const page = await backend.listTurnTapeRecords(
      sessionId, userId, tape.finalize.tapeId, 0, 20,
    );
    assert.ok(page);
    const deferred = page.records.find((message) => message._payloadDeferred === true);
    assert.ok(deferred, "large record is represented only by an exact byte locator until requested");
    assert.equal(deferred.role, "tool");
    assert.ok(typeof deferred._payloadBytes === "number" && deferred._payloadBytes > 1_000_000);
    assert.match(String(deferred._payloadSha256), /^[0-9a-f]{64}$/,
      "the finalized allowlisted payload is hash-addressed before disclosure");
    const ordinal = deferred._recordOrdinal;
    assert.ok(typeof ordinal === "number");

    const metadata = await backend.readTapeRecordPayload(
      sessionId, userId, tape.finalize.tapeId, ordinal, 0, 0,
    );
    assert.ok(metadata);
    assert.equal(metadata.payload.length, 0);
    assert.equal(metadata.msgId, deferred.id);
    assert.equal(metadata.role, "tool");
    assert.equal(metadata.tapeSha256, tape.finalize.tapeSha256);
    const chunks: Buffer[] = [];
    for (let offset = 0; offset < metadata.totalBytes; offset += 1024 * 1024) {
      const chunk = await backend.readTapeRecordPayload(
        sessionId, userId, tape.finalize.tapeId, ordinal, offset,
        Math.min(1024 * 1024, metadata.totalBytes - offset),
      );
      assert.ok(chunk);
      assert.equal(chunk.offset, offset);
      assert.ok(chunk.payload.length <= 1024 * 1024);
      chunks.push(chunk.payload);
    }
    const raw = Buffer.concat(chunks);
    assert.equal(raw.length, metadata.totalBytes);
    assert.equal(raw.length, deferred._payloadBytes);
    assert.equal(sha256(raw), metadata.contentSha256);
    const decoded = JSON.parse(raw.toString("utf8")) as MessageLike & { output?: string };
    assert.equal(decoded.id, deferred.id);
    assert.equal(decoded.text, hugeOutput);
    assert.equal(decoded.output, hugeOutput);
    assert.equal(await backend.readTapeRecordPayload(
      sessionId, "u-someone-else", tape.finalize.tapeId, ordinal,
    ), null);
    assert.equal(await backend.readTapeRecordPayload(
      sessionId, userId, "f".repeat(64), ordinal,
    ), null);
  });

  maybe("unified cold history defers medium tool bodies but keeps final answers inline and exact", async () => {
    const sessionId = "s-direct-medium-tool";
    const userId = "u-direct-medium-tool";
    const mediumTail = "-MEDIUM-TOOL-EXACT-TAIL";
    const mediumOutput = `${"0123456789abcdef".repeat(20_000)}${mediumTail}`;
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = directTape(sessionId, "9".repeat(64), {
      tools: [
        {
          blockId: "small-tool",
          toolName: "Bash",
          inputJson: { command: "printf small" },
          output: "small exact output",
          completed: true,
        },
        {
          blockId: "medium-tool",
          toolName: "Bash",
          inputJson: { command: "produce-medium-output" },
          output: mediumOutput,
          completed: true,
        },
      ],
      text: "final answer stays inline",
    });
    await stageAndFinalize(userId, tape);

    const timeline = await backend.getClientSession(sessionId, userId, { view: "timeline" });
    assert.ok(timeline);
    const messages = timeline.messages as MessageLike[];
    const tools = messages.filter((message) => message.role === "tool");
    assert.equal(tools.length, 2);
    const deferred = tools.find((message) => message._payloadDeferred === true);
    const inline = tools.find((message) => message._payloadDeferred !== true);
    assert.ok(deferred, "the medium tool body travels as an exact lazy locator");
    assert.ok(inline, "small tool output remains inline for immediate rendering");
    assert.ok(Number(deferred._payloadBytes ?? 0) > 128 * 1024);
    assert.ok(Number(deferred._payloadBytes ?? 0) < 1024 * 1024);
    assert.equal(JSON.stringify(timeline).includes(mediumTail), false);
    assert.equal(
      messages.some((message) =>
        message.role === "assistant" &&
        message.text === "final answer stays inline" &&
        message._payloadDeferred !== true),
      true,
    );

    const decoded = await readDeferredRecord(
      sessionId,
      userId,
      tape.finalize.tapeId,
      deferred,
    );
    assert.equal(decoded.text, mediumOutput);
  });

  maybe("timeline GET returns many sub-quantum final answers exactly without substitution", async () => {
    const sessionId = "s-direct-many-large-finals";
    const userId = "u-direct-many-large-finals";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const count = 24;
    for (let index = 0; index < count; index += 1) {
      const marker = `LARGE-FINAL-${index}-TAIL`;
      const tape = directTape(
        sessionId,
        index.toString(16).padStart(64, "0"),
        {
          turnIndex: index + 1,
          createdAt: 1_783_944_200_000 + index,
          text: `${"完整正文".repeat(16_000)}${marker}`,
        },
      );
      await stageAndFinalize(userId, tape);
    }

    const timeline = await backend.getClientSession(sessionId, userId, { view: "timeline" });
    assert.ok(timeline);
    const wire = JSON.stringify(timeline);
    const finals = (timeline.messages as MessageLike[]).filter((message) => message.role === "assistant");
    assert.equal(finals.length, count);
    assert.equal(finals.every((message) => message._payloadDeferred !== true), true);
    assert.ok(Buffer.byteLength(wire, "utf8") < 8 * 1024 * 1024,
      "one page stays inside the physical raw-byte quantum while preserving every exact answer");
    assert.equal(wire.includes("LARGE-FINAL-0-TAIL"), true);
    assert.equal(wire.includes(`LARGE-FINAL-${count - 1}-TAIL`), true);
  });

  maybe("a multi-megabyte final answer is a lazy locator whose exact bytes remain range-readable", async () => {
    const sessionId = "s-direct-huge-final";
    const userId = "u-direct-huge-final";
    const exactTail = "-HUGE-FINAL-EXACT-TAIL";
    const exactText = `${"真实回答".repeat(300_000)}${exactTail}`;
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = directTape(sessionId, "a".repeat(64), { text: exactText });
    await stageAndFinalize(userId, tape);

    const timeline = await backend.getClientSession(sessionId, userId, { view: "timeline" });
    const locator = (timeline!.messages as MessageLike[]).find((message) => message.role === "assistant");
    assert.equal(locator?._payloadDeferred, true);
    assert.ok(Number(locator?._payloadBytes ?? 0) > 1_000_000);
    assert.match(String(locator?._payloadSha256), /^[0-9a-f]{64}$/);
    assert.equal(JSON.stringify(timeline).includes(exactTail), false);
    const decoded = await readDeferredRecord(sessionId, userId, tape.finalize.tapeId, locator!);
    assert.equal(decoded.text, exactText);
  });

  maybe("legacy large rows omit an unknown visible hash, then materialize one on first range read", async () => {
    const sessionId = "s-direct-legacy-large-visible";
    const userId = "u-direct-legacy-large-visible";
    const exactText = `${"旧版完整回答".repeat(220_000)}-LEGACY-EXACT-TAIL`;
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = directTape(sessionId, "b".repeat(64), { text: exactText });
    await stageAndFinalize(userId, tape);
    await pool.query(
      `UPDATE client_session_turn_tape_records
          SET visible_payload=NULL, visible_content_sha256=NULL
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3 AND role='assistant'`,
      [sessionId, userId, tape.finalize.tapeId],
    );

    const timeline = await backend.getClientSession(sessionId, userId, { view: "timeline" });
    const locator = (timeline!.messages as MessageLike[]).find((message) => message.role === "assistant");
    assert.equal(locator?._payloadDeferred, true);
    assert.equal(locator?._payloadSha256, undefined,
      "raw tape hash must never be advertised as the derived visible-payload hash");
    const ordinal = locator?._recordOrdinal;
    assert.ok(typeof ordinal === "number");
    const metadata = await backend.readTapeRecordPayload(
      sessionId, userId, tape.finalize.tapeId, ordinal, 0, 0,
    );
    assert.ok(metadata);
    assert.match(metadata.contentSha256, /^[0-9a-f]{64}$/);
    const decoded = await readDeferredRecord(sessionId, userId, tape.finalize.tapeId, locator!);
    assert.equal(decoded.text, exactText);
    const stored = await pool.query<{
      visible_content_sha256: string | null;
      logical_bytes: string | null;
      stored_bytes: string | null;
      encoding: string | null;
    }>(
      `SELECT visible_content_sha256,
              visible_payload_bytes::text AS logical_bytes,
              CASE WHEN visible_payload IS NULL THEN NULL ELSE octet_length(visible_payload)::text END AS stored_bytes,
              visible_payload_encoding AS encoding
         FROM client_session_turn_tape_records
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3 AND ordinal=$4`,
      [sessionId, userId, tape.finalize.tapeId, ordinal],
    );
    assert.equal(stored.rows[0]?.visible_content_sha256, metadata.contentSha256);
    assert.equal(Number(stored.rows[0]?.logical_bytes), metadata.totalBytes);
    if (stored.rows[0]?.encoding === "gzip") {
      assert.ok(Number(stored.rows[0]?.stored_bytes) > 0 && Number(stored.rows[0]?.stored_bytes) < metadata.totalBytes);
    } else {
      assert.equal(Number(stored.rows[0]?.stored_bytes), metadata.totalBytes);
    }
  });

  maybe("corrupt immutable bytes reject the read instead of producing a truncated or synthetic message", async () => {
    const sessionId = "s-direct-corrupt-record";
    const userId = "u-direct-corrupt-record";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = directTape(sessionId, "4".repeat(64), {
      thinkingText: "must remain exact",
      text: "complete",
    });
    await stageAndFinalize(userId, tape);
    await pool.query(
      `UPDATE client_session_turn_tape_records
          SET payload=$4, visible_payload=$4
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3 AND role='thinking'`,
      [sessionId, userId, tape.finalize.tapeId, Buffer.from('{"broken":', "utf8")],
    );

    await assert.rejects(
      backend.listTurnTapeRecords(sessionId, userId, tape.finalize.tapeId, 0, 20),
      /hash mismatch|JSON invalid|Unexpected end/i,
    );
    await assert.rejects(
      backend.getClientSession(sessionId, userId),
      /hash mismatch|JSON invalid|Unexpected end/i,
    );
  });

  // INC-20260829-PARTIAL-FINAL-TAPE-POISON (gpt-6 audit case 5) — a completed
  // tape whose final assistant record disappears before read must degrade to
  // the header visible_head text instead of rendering the turn with no final
  // assistant message.
  maybe("timeline degrades a records-less terminal tape to the visible_head final text", async () => {
    const sessionId = "s-direct-final-record-missing";
    const userId = "u-direct-final-record-missing";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = directTape(sessionId, "5".repeat(64), {
      text: "零记录带必须回退出的权威可见头全文",
    });
    await stageAndFinalize(userId, tape);
    // Simulate the incident: every semantic record of the finalized tape is
    // gone by the time the browser reads the page.
    await pool.query(
      `DELETE FROM client_session_turn_tape_records
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
      [sessionId, userId, tape.finalize.tapeId],
    );

    const page = await backend.readClientTimelinePage(sessionId, userId, null, 20);
    assert.ok(page);
    const fallback = page.messages.find(
      (message) => message._displayDegradeReason === "final_record_missing",
    );
    assert.ok(fallback, "zero-head terminal tape must degrade, not skip");
    assert.equal(fallback.role, "assistant");
    assert.equal(fallback.text, "零记录带必须回退出的权威可见头全文");
    assert.equal(fallback._displayDegraded, true);
    assert.equal(fallback._turnTapeId, tape.finalize.tapeId);
  });

  maybe("invalid UTF-8 bash-tail bytes on one tape never fail the page read for the others", async () => {
    const sessionId = "s-direct-bash-tail-utf8-poison";
    const userId = "u-direct-bash-tail-utf8-poison";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const poisonTape = directTape(sessionId, "a".repeat(64), {
      text: "毒带之外的最终回答",
      tools: [{
        toolUseId: "tool-poison",
        blockId: "tool-poison",
        toolName: "Bash",
        inputJson: { command: "printf_bad_utf8" },
        inputPreview: "printf_bad_utf8",
        output: "运行中",
        isError: false,
        durationMs: 1,
        ts: 1_783_944_000_001,
        arrivedAt: 1_783_944_000_001,
      }],
      runtimeEvents: [{
        ordinal: 5,
        observedAt: 1_783_944_000_002,
        source: "ccb",
        payload: {
          type: "system",
          subtype: "bash_output_tail",
          tool_use_id: "tool-poison",
          tail: "PLACEHOLDER",
          total_bytes: 7,
          truncated_head: false,
        },
      }],
    });
    await stageAndFinalize(userId, poisonTape);
    const cleanTape = directTape(sessionId, "c".repeat(64), {
      turnIndex: 2,
      text: "干净回合的最终回答",
      tools: [{
        toolUseId: "tool-clean",
        blockId: "tool-clean",
        toolName: "Bash",
        inputJson: { command: "printf ok" },
        inputPreview: "printf ok",
        output: "运行中",
        isError: false,
        durationMs: 1,
        ts: 1_783_944_100_001,
        arrivedAt: 1_783_944_100_001,
      }],
      runtimeEvents: [{
        ordinal: 5,
        observedAt: 1_783_944_100_002,
        source: "ccb",
        payload: {
          type: "system",
          subtype: "bash_output_tail",
          tool_use_id: "tool-clean",
          tail: "CLEAN_TAIL_OK",
          total_bytes: 13,
          truncated_head: false,
        },
      }],
    });
    await stageAndFinalize(userId, cleanTape);
    // Rewrite the poison tape's runtime-event record with invalid UTF-8 bytes
    // (0xff 0xfe 0x41) around the bash_output_tail marker, then force the
    // legacy sidecar-incomplete state so only the raw-byte bypass can find it.
    const poisonBytes = Buffer.concat([
      Buffer.from(`{"id":"rt-poison","role":"runtime-event","text":"tail:`, "utf8"),
      Buffer.from([0xff, 0xfe, 0x41]),
      Buffer.from(
        `","ts":150,"_runtimeEvent":{"type":"system","subtype":"bash_output_tail","tool_use_id":"tool-poison","tail":"POISON_TAIL","total_bytes":7}}`,
        "utf8",
      ),
    ]);
    const poisonSha = sha256(poisonBytes);
    await pool.query(
      `UPDATE client_session_turn_tape_records
          SET payload=$4, visible_payload=$4, content_sha256=$5, visible_content_sha256=$5,
              model_sidecar_complete=FALSE
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3 AND role='runtime-event'`,
      [sessionId, userId, poisonTape.finalize.tapeId, poisonBytes, poisonSha],
    );
    await pool.query(
      `DELETE FROM client_session_turn_tape_model_records
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
      [sessionId, userId, poisonTape.finalize.tapeId],
    );

    // Before the fix the SQL-side convert_from probe threw here for the whole
    // page; now the read must succeed for both tapes.
    const page = await backend.readClientTimelinePage(sessionId, userId, null, 20);
    assert.ok(page);
    const answers = page.messages
      .filter((message) => message.role === "assistant")
      .map((message) => message.text);
    assert.deepEqual([...answers].sort(), ["干净回合的最终回答", "毒带之外的最终回答"]);
    const tails = page.messages.filter((message) => message._timelineAuxiliary === "bash-tail");
    const cleanTail = tails.find((message) =>
      (message._runtimeEvent as { tail?: string } | undefined)?.tail === "CLEAN_TAIL_OK");
    assert.ok(cleanTail, "sidecar-indexed clean tape keeps its exact bash tail");
    const poisonTail = tails.find((message) =>
      (message._runtimeEvent as { tail?: string } | undefined)?.tail === "POISON_TAIL");
    assert.ok(poisonTail, "bypass probed tail still hydrates");
    assert.equal(String(poisonTail.text).includes("\uFFFD"), true,
      "invalid UTF-8 bytes must surface as lossy replacement characters");
  });
});


describe("rev2 visible finalize decoupling", () => {
  maybe("first part keeps terminal status so old equality upload can continue", async () => {
    const sessionId = "s-rev2-status-eq";
    const userId = "c:1";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 1,
      status: "completed",
      turnKey: "a".repeat(64),
      text: "status equality still works",
      createdAt: 1_700_000_000_000,
    });
    const first = tape.parts[0]!;
    await backend.stageLosslessTurnTapePart(userId, first.request, first.bytes);
    const header = (
      await pool.query<{ status: string }>(
        `SELECT status FROM client_session_turn_tapes
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
        [sessionId, userId, tape.finalize.tapeId],
      )
    ).rows[0]!;
    assert.equal(header.status, "completed");
    for (const part of tape.parts.slice(1)) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }
    const result = await backend.finalizeLosslessTurnTape(userId, tape.finalize);
    assert.equal(result.applied, "finalized");
    const hydrated = await backend.getClientSession(sessionId, userId);
    const assistant = (hydrated!.messages as MessageLike[]).find((m) => m.role === "assistant");
    assert.equal(assistant?.text, "status equality still works");
  });

  maybe("engine complete is visible even if materialization is killed every batch and later fails", async () => {
    const sessionId = "s-rev2-kill-batch";
    const userId = "c:1";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const runtimeEvents = Array.from({ length: LOSSLESS_TURN_RECORD_STAGE_BATCH_SIZE + 5 }, (_, index) => ({
      ordinal: index + 1,
      observedAt: 1_700_000_000_000 + index,
      source: "gateway",
      payload: { type: "batch-boundary", index },
    }));
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 3,
      status: "completed",
      turnKey: "b".repeat(64),
      text: "visible before records",
      createdAt: 1_700_000_000_100,
      runtimeEvents,
    });
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }
    const partsBefore = Number((
      await pool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM client_session_turn_tape_parts
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
        [sessionId, userId, tape.finalize.tapeId],
      )
    ).rows[0]?.n ?? "0");
    assert.ok(partsBefore > 0);
    const first = await backend.finalizeLosslessTurnTape(userId, {
      ...tape.finalize,
      settlement: {
        billingAnchorId: `srv-${sessionId}-main-t3`,
        engineBillings: [],
        text: "visible before records",
        ts: 1_700_000_000_100,
      },
    }, { afterStageBatch() { throw new Error("materialization killed"); } });
    assert.equal(first.applied, "finalized");
    const partsAfterKill = Number((
      await pool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM client_session_turn_tape_parts
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
        [sessionId, userId, tape.finalize.tapeId],
      )
    ).rows[0]?.n ?? "0");
    assert.equal(partsAfterKill, partsBefore);
    const visible = await backend.getClientSession(sessionId, userId);
    const assistant = (visible!.messages as MessageLike[]).find((m) => m.role === "assistant");
    assert.equal(assistant?.text, "visible before records");
    const resumed = await backend.finalizeLosslessTurnTape(userId, tape.finalize);
    assert.equal(resumed.applied, "finalized");
    assert.ok(resumed.recordCount > 1);
    const partsFinal = Number((
      await pool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM client_session_turn_tape_parts
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
        [sessionId, userId, tape.finalize.tapeId],
      )
    ).rows[0]?.n ?? "0");
    assert.equal(partsFinal, 0);
    await pool.query(
      `UPDATE client_session_turn_tapes
          SET materialization_status='failed', materialization_attempts=8
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
      [sessionId, userId, tape.finalize.tapeId],
    );
    const still = await backend.getClientSession(sessionId, userId);
    const stillAssistant = (still!.messages as MessageLike[]).find((m) => m.role === "assistant");
    assert.ok(typeof stillAssistant?.text === "string" && stillAssistant.text.length > 0);
  });

  maybe("Phase A only does not run Phase B even when materialize later 57014s", async () => {
    const sessionId = "s-rev3-http-phase-a";
    const userId = "c:1";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 8,
      status: "completed",
      turnKey: "c".repeat(64),
      text: "phase a only",
      createdAt: 1_700_000_100_000,
    });
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }
    const visible = await backend.finalizeLosslessTurnTape(userId, {
      ...tape.finalize,
      settlement: {
        billingAnchorId: `srv-${sessionId}-main-t8`,
        engineBillings: [],
        text: "phase a only",
        ts: 1_700_000_100_000,
      },
    }, { materialize: false });
    assert.equal(visible.applied, "finalized");
    assert.equal(visible.settlementHandoff, true);
    const timelineBeforeMaterialization = await backend.getClientSession(
      sessionId,
      userId,
      { view: "timeline" },
    );
    const visibleAssistant = (timelineBeforeMaterialization!.messages as MessageLike[])
      .find((message) => message.role === "assistant");
    assert.equal(visibleAssistant?.text, "phase a only");
    const parts = Number((
      await pool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM client_session_turn_tape_parts
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
        [sessionId, userId, tape.finalize.tapeId],
      )
    ).rows[0]?.n ?? "0");
    assert.ok(parts > 0);
    try {
      const second = await backend.finalizeLosslessTurnTape(userId, tape.finalize, {
        afterStageBatch() {
          throw Object.assign(new Error("statement timeout"), { code: "57014" });
        },
      });
      assert.equal(second.applied, "finalized");
    } catch (err) {
      assert.match(String((err as Error).message ?? err), /statement timeout|57014|pending|killed/i);
    }
    const partsAfter = Number((
      await pool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM client_session_turn_tape_parts
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
        [sessionId, userId, tape.finalize.tapeId],
      )
    ).rows[0]?.n ?? "0");
    assert.equal(partsAfter, parts);
    const mat = (
      await pool.query<{ materialization_status: string }>(
        `SELECT materialization_status FROM client_session_turn_tapes
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
        [sessionId, userId, tape.finalize.tapeId],
      )
    ).rows[0];
    assert.notEqual(mat?.materialization_status, "complete");
    const hydrated = await backend.getClientSession(sessionId, userId);
    const assistant = (hydrated!.messages as MessageLike[]).find((m) => m.role === "assistant");
    assert.equal(assistant?.text, "phase a only");
  });

  maybe("Phase B exact-record publication advances timeline identity exactly once", async () => {
    const sessionId = "s-rev3-phase-b-identity";
    const userId = "c:1";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 12,
      status: "completed",
      turnKey: "1".repeat(64),
      text: "phase b exact answer",
      createdAt: 1_700_000_500_000,
      tools: [{
        blockId: "phase-b-tool",
        toolName: "Bash",
        inputJson: { command: "printf exact" },
        output: "exact",
        completed: true,
      }],
    });
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }
    const visible = await backend.finalizeLosslessTurnTape(userId, {
      ...tape.finalize,
      settlement: {
        billingAnchorId: `srv-${sessionId}-main-t12`,
        engineBillings: [],
        text: "phase b exact answer",
        ts: 1_700_000_500_000,
      },
    }, { materialize: false });
    assert.equal(visible.applied, "finalized");
    const before = (
      await pool.query<{ history_revision: string; timeline_generation: string }>(
        `SELECT history_revision::text,timeline_generation::text
           FROM client_sessions WHERE id=$1 AND user_id=$2`,
        [sessionId, userId],
      )
    ).rows[0]!;
    const fallback = await backend.getClientSession(sessionId, userId, { view: "timeline" });
    assert.equal(
      (fallback!.messages as MessageLike[]).find((message) => message.role === "assistant")
        ?._displayDegradeReason,
      "records_unpublished",
    );

    const materialized = await backend.finalizeLosslessTurnTape(userId, tape.finalize);
    assert.equal(materialized.applied, "finalized");
    assert.ok(materialized.recordCount > 1);
    const after = (
      await pool.query<{ history_revision: string; timeline_generation: string }>(
        `SELECT history_revision::text,timeline_generation::text
           FROM client_sessions WHERE id=$1 AND user_id=$2`,
        [sessionId, userId],
      )
    ).rows[0]!;
    assert.equal(BigInt(after.history_revision), BigInt(before.history_revision) + 1n);
    assert.equal(BigInt(after.timeline_generation), BigInt(before.timeline_generation) + 1n);
    const exact = await backend.getClientSession(sessionId, userId, { view: "timeline" });
    assert.ok((exact!.messages as MessageLike[]).some((message) => message.role === "tool"));
    assert.equal(
      (exact!.messages as MessageLike[]).some(
        (message) => message._displayDegradeReason === "records_unpublished",
      ),
      false,
    );

    const replay = await backend.finalizeLosslessTurnTape(userId, tape.finalize);
    assert.equal(replay.applied, "idempotent");
    const afterReplay = (
      await pool.query<{ history_revision: string; timeline_generation: string }>(
        `SELECT history_revision::text,timeline_generation::text
           FROM client_sessions WHERE id=$1 AND user_id=$2`,
        [sessionId, userId],
      )
    ).rows[0]!;
    assert.deepEqual(afterReplay, after);
  });

  maybe("USER_CANCELLED empty settlement recovers live-frame text and marks records pending", async () => {
    const sessionId = "s-rev6-cancel-partial";
    const userId = "c:1";
    const dispatchId = randomUUID();
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    await pool.query(
      `INSERT INTO turn_dispatches
         (dispatch_id,user_id,session_id,client_message_id,agent_id,request_hash,
          billing_request_id,status,owner_id,lease_until)
       VALUES ($1,1,$2,'cm-cancel-partial','main',$3,$4,'accepted','test-owner',NOW()+INTERVAL '1 minute')`,
      [dispatchId, sessionId, "2".repeat(64), `billing-${dispatchId}`],
    );
    await persistGatewayLiveFrame(pool, {
      uid: 1n,
      sessionId,
      clientMessageId: "cm-cancel-partial",
      agentContainerId: 444,
      sessionKey: `agent:main:webchat:dm:${sessionId}`,
      frameSeq: 1,
      payload: JSON.stringify({
        type: "outbound.message",
        blocks: [{ kind: "text", text: "partial answer before stop" }],
      }),
    });
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 1,
      status: "interrupted",
      turnKey: "3".repeat(64),
      text: "本轮已由用户停止。",
      createdAt: 1_700_000_600_000,
    });
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes, {
        dispatchId,
        attemptNo: 1,
      });
    }
    const visible = await backend.finalizeLosslessTurnTape(userId, {
      ...tape.finalize,
      dispatchId,
      attemptNo: 1,
      settlement: {
        billingAnchorId: `srv-${sessionId}-main-t1`,
        engineBillings: [],
        text: "",
        ts: 1_700_000_600_000,
        errorCode: "USER_CANCELLED",
      },
    }, { materialize: false });
    assert.equal(visible.applied, "finalized");
    const head = (
      await pool.query<{ visible_head: { text?: string; errorCode?: string; partial?: boolean } }>(
        `SELECT visible_head FROM client_session_turn_tapes
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
        [sessionId, userId, tape.finalize.tapeId],
      )
    ).rows[0]!.visible_head;
    assert.equal(head.text, "partial answer before stop");
    assert.equal(head.errorCode, "USER_CANCELLED");
    assert.equal(head.partial, true);
    const timeline = await backend.getClientSession(sessionId, userId, { view: "timeline" });
    const assistant = (timeline!.messages as MessageLike[]).find((message) => message.role === "assistant");
    assert.equal(assistant?.text, "partial answer before stop");
    assert.equal(assistant?._displayDegradeReason, "records_unpublished");
    assert.equal(assistant?._recordsPending, true);
    assert.equal(assistant?._errorCode, "USER_CANCELLED");
    assert.equal(assistant?._visibleHeadPartial, true);
    assert.equal(String(assistant?.text ?? "").includes("过程记录"), false);
  });

  maybe("records_unpublished fallback carries settled usage without placeholder body", async () => {
    const sessionId = "s-rev6-unpublished-usage";
    const userId = "c:1";
    const requestId = "req-unpublished-window";
    const turnKey = "5".repeat(64);
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 2,
      status: "interrupted",
      turnKey,
      text: "",
      createdAt: 1_700_000_800_000,
    });
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }
    const visible = await backend.finalizeLosslessTurnTape(userId, {
      ...tape.finalize,
      settlement: {
        billingAnchorId: `srv-${sessionId}-main-t2`,
        requestId,
        engineBillings: [{
          requestId,
          engineSessionId: "eng-unpublished",
          status: "success",
          durationMs: 12,
        }],
        text: "",
        ts: 1_700_000_800_000,
        errorCode: "USER_CANCELLED",
      },
    }, { materialize: false });
    assert.equal(visible.applied, "finalized");
    await pool.query(
      `INSERT INTO pending_usage_patches
         (request_id,user_id,session_id,turn_key,cost_credits,created_at)
       VALUES ($1,$2,$3,$4,'256',1)`,
      [requestId, userId, sessionId, turnKey],
    );
    const timeline = await backend.getClientSession(sessionId, userId, { view: "timeline" });
    const messages = timeline!.messages as MessageLike[];
    const assistant = messages.find((message) => message.role === "assistant");
    assert.equal(assistant?._displayDegradeReason, "records_unpublished");
    assert.equal(assistant?._recordsPending, true);
    assert.equal(assistant?.text, "");
    assert.equal(String(assistant?.text ?? "").includes("过程记录"), false);
    const usage = assistant?.usage as { traceId?: string; costCredits?: string; waived?: boolean } | undefined;
    assert.equal(usage?.traceId, requestId);
    assert.equal(usage?.costCredits, "256");
    assert.equal(usage?.waived, undefined);
    assert.equal(
      messages.some((message) => message.role === "thinking" || message.role === "tool"),
      false,
    );

    const exact = await backend.getClientSession(sessionId, userId);
    const exactAssistant = (exact!.messages as MessageLike[]).find((message) => message.role === "assistant");
    const exactUsage = exactAssistant?.usage as { traceId?: string; costCredits?: string } | undefined;
    assert.equal(exactUsage?.traceId, requestId);
    assert.equal(exactUsage?.costCredits, "256");
    assert.equal(
      (exact!.messages as MessageLike[]).some((message) => message.role === "thinking" || message.role === "tool"),
      false,
    );
  });

  maybe("batch materialize 3316 records stays in seconds and is idempotent", async () => {
    const sessionId = "s-rev6-batch-3316";
    const userId = "c:1";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const runtimeEvents = Array.from({ length: 3316 }, (_, index) => ({
      ordinal: index + 1,
      observedAt: 1_700_000_700_000 + index,
      source: "gateway",
      payload: { type: "bench", index },
    }));
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 30,
      status: "completed",
      turnKey: "4".repeat(64),
      text: "batch answer",
      createdAt: 1_700_000_700_000,
      runtimeEvents,
    });
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }
    const t0 = performance.now();
    const first = await backend.finalizeLosslessTurnTape(userId, {
      ...tape.finalize,
      settlement: {
        billingAnchorId: `srv-${sessionId}-main-t30`,
        engineBillings: [],
        text: "batch answer",
        ts: 1_700_000_700_000,
      },
    });
    const firstMs = performance.now() - t0;
    assert.equal(first.applied, "finalized");
    const count1 = Number((
      await pool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM client_session_turn_tape_records
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
        [sessionId, userId, tape.finalize.tapeId],
      )
    ).rows[0]?.n ?? "0");
    assert.ok(count1 >= 3316, `expected >=3316 records, got ${count1}`);
    const orderOk = (
      await pool.query<{ ok: boolean }>(
        `SELECT NOT EXISTS (
           SELECT 1 FROM (
             SELECT ordinal, row_number() OVER (ORDER BY ordinal) - 1 AS expected
               FROM client_session_turn_tape_records
              WHERE session_id=$1 AND user_id=$2 AND tape_id=$3
           ) q WHERE ordinal <> expected
         ) AS ok`,
        [sessionId, userId, tape.finalize.tapeId],
      )
    ).rows[0]?.ok;
    assert.equal(orderOk, true);
    const t1 = performance.now();
    const second = await backend.finalizeLosslessTurnTape(userId, tape.finalize);
    const secondMs = performance.now() - t1;
    assert.equal(second.applied, "idempotent");
    const count2 = Number((
      await pool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM client_session_turn_tape_records
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
        [sessionId, userId, tape.finalize.tapeId],
      )
    ).rows[0]?.n ?? "0");
    assert.equal(count2, count1);
    assert.ok(firstMs < 20_000, `3316-row materialize took ${Math.round(firstMs)}ms`);
    console.log(JSON.stringify({
      integ3316FirstMs: Math.round(firstMs),
      integ3316SecondMs: Math.round(secondMs),
      recordCount: count1,
    }));
  });

  maybe("duplicate Phase A does not hot-reactivate a failed materialization job", async () => {
    const sessionId = "s-rev3-failed-job-cold";
    const userId = "c:1";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 11,
      status: "completed",
      turnKey: "f".repeat(64),
      text: "visible while cold",
      createdAt: 1_700_000_400_000,
    });
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }
    const settlement = {
      billingAnchorId: `srv-${sessionId}-main-t11`,
      engineBillings: [],
      text: "visible while cold",
      ts: 1_700_000_400_000,
    };
    await backend.finalizeLosslessTurnTape(userId, {
      ...tape.finalize,
      settlement,
    }, { materialize: false });
    await pool.query(
      `UPDATE turn_tape_materialization_jobs
          SET status='failed', attempt=8,
              next_attempt_at=NOW()+INTERVAL '1 hour',
              last_error='permanent poison'
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
      [sessionId, userId, tape.finalize.tapeId],
    );
    const before = (
      await pool.query<{ status: string; attempt: number; next_attempt_at: string }>(
        `SELECT status,attempt,next_attempt_at::text
           FROM turn_tape_materialization_jobs
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
        [sessionId, userId, tape.finalize.tapeId],
      )
    ).rows[0]!;
    await backend.finalizeLosslessTurnTape(userId, {
      ...tape.finalize,
      settlement,
    }, { materialize: false });
    const after = (
      await pool.query<{
        status: string;
        attempt: number;
        next_attempt_at: string;
        last_error: string;
      }>(
        `SELECT status,attempt,next_attempt_at::text,last_error
           FROM turn_tape_materialization_jobs
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
        [sessionId, userId, tape.finalize.tapeId],
      )
    ).rows[0]!;
    assert.equal(after.status, "failed");
    assert.equal(after.attempt, before.attempt);
    assert.equal(after.next_attempt_at, before.next_attempt_at);
    assert.equal(after.last_error, "permanent poison");
    const timeline = await backend.getClientSession(sessionId, userId, { view: "timeline" });
    assert.equal(
      (timeline!.messages as MessageLike[])
        .find((message) => message.role === "assistant")?.text,
      "visible while cold",
    );
  });

  maybe("job-local staging isolates interleaved tapes and fences a replacement lease on exact replay", async () => {
    const userId = "c:1";
    async function prepare(sessionId: string, digit: string) {
      await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
      const tape = buildTape({
        sessionId, agentId: "main", turnIndex: 21, status: "completed",
        turnKey: digit.repeat(64), text: sessionId, createdAt: 1_700_000_500_000,
      });
      for (const part of tape.parts) {
        await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
      }
      await backend.finalizeLosslessTurnTape(userId, {
        ...tape.finalize, settlement: {
          billingAnchorId: `srv-${sessionId}-main-t21`,
          engineBillings: [], text: sessionId, ts: 1_700_000_500_000,
        },
      }, { materialize: false });
      const [job] = await claimDueMaterializationJobs(pool, { ownerId: sessionId, limit: 1 });
      assert.equal(job?.sessionId, sessionId);
      return { request: tape.finalize, job: job! };
    }
    const a = await prepare("s-heartbeat-a", "2");
    const b = await prepare("s-heartbeat-b", "3");
    const calls: string[] = [];
    const old = backend.finalizeLosslessTurnTape(userId, a.request, {
      materializationLease: a.job,
      async afterStageBatch() {
        calls.push("a");
        assert.ok(await renewMaterializationLease(pool, a.job));
        const other = await backend.finalizeLosslessTurnTape(userId, b.request, {
          materializationLease: b.job,
          async afterStageBatch() {
            calls.push("b");
            assert.ok(await renewMaterializationLease(pool, b.job));
          },
        });
        assert.equal(other.applied, "finalized");
        await pool.query("UPDATE turn_tape_materialization_jobs SET lease_until=NOW()-interval '1 second' WHERE job_id=$1", [a.job.jobId]);
        assert.equal(await renewMaterializationLease(pool, a.job), false, "an expired heartbeat cannot resurrect a lease");
        const [replacement] = await claimDueMaterializationJobs(pool, { ownerId: "successor", limit: 1 });
        assert.equal(replacement?.jobId, a.job.jobId);
        assert.equal(await renewMaterializationLease(pool, a.job), false);
        // Same backend, same key, while the original finalize is still active:
        // all rows now exist. The old owner must not share this successful result.
        const replay = await backend.finalizeLosslessTurnTape(userId, a.request, {
          materializationLease: replacement!,
          afterStageBatch() { assert.fail("exact replay must not rewrite staged rows"); },
        });
        assert.equal(replay.applied, "finalized");
      },
    });
    await assert.rejects(old, /materialization lease lost before publication/);
    assert.deepEqual(calls, ["a", "b"]);
    const rows = await pool.query(
      `SELECT session_id FROM client_session_turn_tapes WHERE session_id=ANY($1)
        AND finalized_at IS NOT NULL AND materialization_status='complete' ORDER BY session_id`,
      [[a.job.sessionId, b.job.sessionId]],
    );
    assert.deepEqual(rows.rows.map((r) => r.session_id), [a.job.sessionId, b.job.sessionId]);
  });

  maybe("Phase B materialize does not re-enqueue an in-flight leased job; batch renew still holds", async () => {
    const sessionId = "s-rev5-phaseb-no-reenqueue";
    const userId = "c:1";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 21,
      status: "completed",
      turnKey: "9".repeat(64),
      text: "phase b must not self-evict",
      createdAt: 1_700_000_500_000,
    });
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }
    const settlement = {
      billingAnchorId: `srv-${sessionId}-main-t21`,
      engineBillings: [],
      text: "phase b must not self-evict",
      ts: 1_700_000_500_000,
    };
    await backend.finalizeLosslessTurnTape(userId, {
      ...tape.finalize,
      settlement,
    }, { materialize: false });
    const claimed = await claimDueMaterializationJobs(pool, {
      ownerId: "phase-b-worker",
      leaseMs: 60_000,
    });
    assert.equal(claimed.length, 1);
    const job = claimed[0]!;
    let enqueueSql = 0;
    _setPhaseASqlObserver((sql) => {
      if (/INSERT INTO turn_tape_materialization_jobs/i.test(sql)) enqueueSql += 1;
    });
    try {
      const result = await backend.finalizeLosslessTurnTape(userId, tape.finalize, {
        materializationLease: job,
        async afterStageBatch() {
          const held = await renewMaterializationLease(pool, job);
          assert.equal(held, true, "Phase B re-enqueue must not evict the in-flight lease");
        },
      });
      assert.equal(result.applied, "finalized");
    } finally {
      _setPhaseASqlObserver(null);
    }
    assert.equal(enqueueSql, 0, "worker Phase B must not call enqueueMaterializationJob");
    const after = (
      await pool.query<{ status: string; lease_owner: string | null; lease_epoch: string }>(
        `SELECT status, lease_owner, lease_epoch::text
           FROM turn_tape_materialization_jobs
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
        [sessionId, userId, tape.finalize.tapeId],
      )
    ).rows[0]!;
    assert.equal(after.status, "leased");
    assert.equal(after.lease_owner, "phase-b-worker");
    assert.equal(after.lease_epoch, String(job.leaseEpoch));
    assert.equal(await renewMaterializationLease(pool, job), true);
  });

  maybe("visible + failed materialization still builds the next engine context", async () => {
    const sessionId = "s-rev3-engine-visible";
    const userId = "c:1";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 9,
      status: "completed",
      turnKey: "d".repeat(64),
      text: "visible context",
      createdAt: 1_700_000_200_000,
    });
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }
    await backend.finalizeLosslessTurnTape(userId, {
      ...tape.finalize,
      settlement: {
        billingAnchorId: `srv-${sessionId}-main-t9`,
        engineBillings: [],
        text: "visible context",
        ts: 1_700_000_200_000,
      },
    }, { materialize: false });
    await pool.query(
      `UPDATE client_session_turn_tapes
          SET materialization_status='failed', materialization_attempts=8
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
      [sessionId, userId, tape.finalize.tapeId],
    );
    const context = await backend.getEngineContextMessages(sessionId, userId);
    assert.ok(Array.isArray(context));
    const texts = context.map((message) => `${message.role}:${String(message.text ?? "")}`);
    assert.ok(
      texts.some((row) => row.includes("visible")),
      `engine context missing visible stub: ${JSON.stringify(texts)}`,
    );
  });

  maybe("tool-only tape uses one canonical billing anchor", async () => {
    const sessionId = "s-rev3-tool-only";
    const userId = "c:1";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 10,
      status: "completed",
      turnKey: "e".repeat(64),
      text: "",
      createdAt: 1_700_000_300_000,
      tools: [{
        blockId: "only-tool",
        toolName: "Bash",
        inputJson: { command: "true" },
        output: "ok",
        completed: true,
      }],
    });
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }
    const visible = await backend.finalizeLosslessTurnTape(userId, {
      ...tape.finalize,
      settlement: {
        billingAnchorId: `srv-${sessionId}-main-t10-tool-only-tool`,
        engineBillings: [],
        text: "",
        ts: 1_700_000_300_000,
      },
    }, { materialize: false });
    assert.equal(visible.applied, "finalized");
    await backend.finalizeLosslessTurnTape(userId, tape.finalize);
    const hydrated = await backend.getClientSession(sessionId, userId);
    const assistants = (hydrated!.messages as MessageLike[]).filter((m) => m._turnTapeId === tape.finalize.tapeId);
    assert.equal(assistants.length, 1);
  });

  maybe("legacy finalize without settlement does not scan tape parts on HTTP Phase A", async () => {
    const sessionId = "s-rev4-http-no-parts";
    const userId = "c:1";
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 11,
      status: "completed",
      turnKey: "f".repeat(64),
      text: "must not load parts",
      createdAt: 1_700_000_400_000,
    });
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }
    let partPayloadReads = 0;
    _setPhaseASqlObserver((sql) => {
      if (/client_session_turn_tape_parts/i.test(sql) && /\bpayload\b/i.test(sql)) {
        partPayloadReads += 1;
      }
    });
    try {
      const result = await backend.finalizeLosslessTurnTape(userId, tape.finalize, { materialize: false });
      assert.equal(result.applied, "finalized");
      assert.equal(partPayloadReads, 0);
    } finally {
      _setPhaseASqlObserver(null);
    }
  });

  maybe("legacy order-sensitive settlement hash upgrades after semantic authority verification", async () => {
    const sessionId = "s-rev4-stable-settlement-hash";
    const userId = "c:1";
    const turnKey = "8".repeat(64);
    const requestId = "3".repeat(32);
    const engineBilling = {
      requestId,
      turnKey,
      engineSessionId: `oceng-${"4".repeat(48)}`,
      status: "success" as const,
      durationMs: 7,
      usage: { input_tokens: 11, output_tokens: 5 },
    };
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 13,
      status: "completed",
      turnKey,
      requestId,
      text: "stable settlement",
      createdAt: 1_700_000_600_000,
      engineBilling,
    });
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }
    const billingAnchorId = `srv-${sessionId}-main-t13`;
    const settlementBillings = [{
      status: "success" as const,
      usage: { output_tokens: 5, input_tokens: 11 },
      durationMs: 7,
      engineSessionId: `oceng-${"4".repeat(48)}`,
      turnKey,
      requestId,
    }];
    const visible = await backend.finalizeLosslessTurnTape(userId, {
      ...tape.finalize,
      settlement: {
        billingAnchorId,
        requestId,
        engineBillings: settlementBillings,
        text: "stable settlement",
        ts: 1_700_000_600_000,
      },
    }, { materialize: false });
    assert.equal(visible.applied, "finalized");
    const legacyHash = createHash("sha256").update(JSON.stringify({
      billingAnchorId,
      requestId,
      engineBillings: settlementBillings,
    })).digest("hex");
    await pool.query(
      `UPDATE client_session_turn_tapes SET settlement_hash=$4
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
      [sessionId, userId, tape.finalize.tapeId, legacyHash],
    );
    await pool.query(
      `UPDATE turn_tape_settlement_jobs SET settlement_hash=$4
        WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
      [sessionId, userId, tape.finalize.tapeId, legacyHash],
    );
    const materialized = await backend.finalizeLosslessTurnTape(userId, tape.finalize);
    assert.equal(materialized.applied, "finalized");
    const repaired = (
      await pool.query<{
        settlement_hash: string;
        settlement_verified_at: string | null;
        materialization_status: string;
      }>(
        `SELECT settlement_hash, settlement_verified_at::text, materialization_status
           FROM client_session_turn_tapes
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
        [sessionId, userId, tape.finalize.tapeId],
      )
    ).rows[0]!;
    assert.notEqual(repaired.settlement_hash, legacyHash);
    assert.ok(repaired.settlement_verified_at);
    assert.equal(repaired.materialization_status, "complete");
    const jobHash = (
      await pool.query<{ settlement_hash: string; status: string }>(
        `SELECT settlement_hash,status FROM turn_tape_settlement_jobs
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
        [sessionId, userId, tape.finalize.tapeId],
      )
    ).rows[0]!;
    assert.equal(jobHash.settlement_hash, repaired.settlement_hash);
    assert.equal(jobHash.status, "queued");
  });

  maybe("wrong billingAnchorId with matching billings is rejected before verify", async () => {
    const sessionId = "s-rev4-anchor-mismatch";
    const userId = "c:1";
    const turnKey = "9".repeat(64);
    const requestId = "1".repeat(32);
    const engineBilling = {
      requestId,
      turnKey,
      engineSessionId: `oceng-${"2".repeat(48)}`,
      status: "success" as const,
      durationMs: 5,
    };
    await backend.upsertClientSession(mkSession({ id: sessionId, userId }));
    const tape = buildTape({
      sessionId,
      agentId: "main",
      turnIndex: 12,
      status: "completed",
      turnKey,
      requestId,
      text: "paid answer",
      createdAt: 1_700_000_500_000,
      engineBilling,
    });
    for (const part of tape.parts) {
      await backend.stageLosslessTurnTapePart(userId, part.request, part.bytes);
    }
    const canonicalAnchor = `srv-${sessionId}-main-t12`;
    await backend.finalizeLosslessTurnTape(userId, {
      ...tape.finalize,
      settlement: {
        billingAnchorId: `${canonicalAnchor}-WRONG`,
        requestId,
        engineBillings: [engineBilling],
        text: "paid answer",
        ts: 1_700_000_500_000,
      },
    }, { materialize: false });
    await assert.rejects(
      () => backend.finalizeLosslessTurnTape(userId, {
        ...tape.finalize,
        settlement: {
          billingAnchorId: `${canonicalAnchor}-WRONG`,
          requestId,
          engineBillings: [engineBilling],
          text: "paid answer",
          ts: 1_700_000_500_000,
        },
      }),
      /billingAnchorId mismatch/,
    );
    const header = (
      await pool.query<{ settlement_verified_at: string | null }>(
        `SELECT settlement_verified_at::text FROM client_session_turn_tapes
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
        [sessionId, userId, tape.finalize.tapeId],
      )
    ).rows[0];
    assert.equal(header?.settlement_verified_at, null);
    const jobs = (
      await pool.query<{ status: string }>(
        `SELECT status FROM turn_tape_settlement_jobs
          WHERE session_id=$1 AND user_id=$2 AND tape_id=$3`,
        [sessionId, userId, tape.finalize.tapeId],
      )
    ).rows;
    assert.ok(jobs.length > 0);
    assert.ok(jobs.every((job) => job.status === "held"));
  });
});
