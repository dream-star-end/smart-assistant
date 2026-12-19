/** Isolated PostgreSQL sessions-backend harness and finalized-turn / refused-recovery proofs. */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Api, Db, SessionsBackend } from "../boxIncidentProofFixture.js";
import { proveEmptyRecoveryCliResult } from "../boxReadPdfProof.js";
import { proveRefusedRecoveryClosed as refusedRecoveryProof } from "../boxRefusedRecoveryProof.js";
import { type BoxProofContext, fail } from "./context.js";

/** The sessions backend on its own schema of the test database, built from the
 * product's migrations the way its integration suite builds it. The schema has
 * a random name and is dropped again; nothing else in the database is touched. */
export async function withSessionsBackend<T>(
  ctx: BoxProofContext,
  api: Api,
  config: unknown,
  run: (backend: SessionsBackend, db: Db) => Promise<T>,
): Promise<T> {
  const { candidate, cleanups } = ctx;
  const pg = await import("pg");
  const Pool = (pg.default ?? pg).Pool;
  const schema = `oc_incident_proof_${randomBytes(6).toString("hex")}`;
  const admin = new Pool({ ...(config as object), max: 1 });
  const pool = new Pool({ ...(config as object), max: 6, options: `-c search_path=${schema}`, application_name: schema });
  /** Dropping the schema is part of the result: a schema left behind fails the gate. It does not
   * wait for the backend's pool: its sessions are ended from the admin connection first, so a
   * stuck query cannot keep the schema alive. Runs once however many paths ask for it. */
  let dropping: Promise<void> | undefined;
  const drop = (): Promise<void> =>
    (dropping ??= (async () => {
      void pool.end().catch((error: unknown) => {
        console.error("[box-incident-proofs] sessions pool.end:", error instanceof Error ? error.message : String(error));
      });
      try {
        await admin.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE application_name=$1 AND pid <> pg_backend_pid()`,
          [schema],
        );
        await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        const left = await admin.query("SELECT 1 FROM pg_namespace WHERE nspname=$1", [schema]);
        if (left.rows.length !== 0) fail("SESSIONS_SCHEMA_LEFT_BEHIND");
      } finally {
        void admin.end().catch((error: unknown) => {
          console.error("[box-incident-proofs] sessions admin.end:", error instanceof Error ? error.message : String(error));
        });
      }
    })());
  // the pool's sessions are ended on purpose during cleanup
  pool.on("error", () => {});
  cleanups.add(drop);
  await admin.query("CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public");
  await admin.query(`CREATE SCHEMA ${schema}`);
  try {
    const migrate = async (...names: string[]) => {
      for (const name of names) {
        await pool.query(readFileSync(join(candidate, "packages/commercial/src/db/migrations", name), "utf8"));
      }
    };
    await migrate(
      "0066_wechat_pointer_outbox_audit.sql",
      "0078_wechat_outbox_backoff_hol.sql",
      "0134_sessions_master_pg.sql",
      "0147_lossless_turn_tapes.sql",
      "0159_goal_state.sql",
      "0157_lossless_runtime_batches.sql",
    );
    // 0170 alters three billing/observability tables; OCV5-1050 turnRecoveryStore reads request_finalize_journal.ctx
    await pool.query(`CREATE TABLE request_finalize_journal (request_id TEXT PRIMARY KEY, ctx JSONB NOT NULL DEFAULT '{}'::jsonb);
      CREATE TABLE usage_records (id BIGSERIAL PRIMARY KEY, user_id BIGINT, turn_key TEXT, status TEXT,
        output_tokens BIGINT NOT NULL DEFAULT 0, cache_read_tokens BIGINT NOT NULL DEFAULT 0);
      CREATE TABLE turn_traces (trace_id TEXT PRIMARY KEY)`);
    await migrate(
      "0170_durable_turn_dispatch.sql",
      "0173_client_session_model.sql",
      "0175_client_session_history_revision.sql",
      "0176_direct_turn_timeline.sql",
      "0177_unified_client_timeline.sql",
    );
    await pool.query("CREATE TABLE users (id BIGINT PRIMARY KEY)");
    await migrate(
      "0181_turn_tape_recovery_links.sql",
      "0196_client_session_workspace_mode.sql",
      "0201_durable_live_turn_frames.sql",
      "0202_turn_recovery_control.sql",
      "0228_turn_visible_finalize.sql",
      "0229_turn_finalize_integrity.sql",
      "0230_chat_projects.sql",
      "0231_turn_tape_materialization_resilience.sql",
      "0233_client_session_list_archived_at.sql",
      "0239_turn_dispatch_shutdown_ctx.sql",
      "0240_client_session_last_read_at.sql",
      "0241_raise_last_read_watermark.sql",
      "0243_live_unit_checkpoints.sql",
      "0246_chat_project_board_bind.sql",
      "0323_turn_dispatches_trace_id.sql",
      existsSync(join(candidate, "packages/commercial/src/db/migrations/0346_commercial_perf_timeline_and_live_snapshot.sql"))
        ? "0346_commercial_perf_timeline_and_live_snapshot.sql"
        : "0350_perf_timeline_and_live_snapshot.sql",
      ...(existsSync(join(candidate, "packages/commercial/src/db/migrations/20261208160001_tape_payload_compression_and_tier.sql"))
        ? ["20261208160001_tape_payload_compression_and_tier.sql"]
        : []),
    );
    // PR-2a/2b: session upsert/delete and dispatch reconciler write authz_revocation_epochs and
    // revoked_action_scopes in-tx (same stub + migration as pgSessionsBackend.integ.test.ts).
    if (existsSync(join(candidate, "packages/commercial/src/db/migrations/20261213033000_p0_authz_revocation_and_system_action_proposals.sql"))) {
      await pool.query("CREATE TABLE IF NOT EXISTS system_action_receipts (id BIGSERIAL PRIMARY KEY)");
      await migrate("20261213033000_p0_authz_revocation_and_system_action_proposals.sql");
    }
    // columns and tables the backend's SQL reads that belong to migration chains outside this slice
    await pool.query(`CREATE TABLE agent_containers (id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL,
        state TEXT NOT NULL, runtime_kind TEXT NOT NULL DEFAULT 'docker');
      CREATE TABLE admin_audit (id BIGSERIAL PRIMARY KEY, admin_id BIGINT NOT NULL, action TEXT NOT NULL, target TEXT,
        before JSONB, after JSONB, ip INET, user_agent TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
      ALTER TABLE turn_dispatches ADD COLUMN IF NOT EXISTS agent_container_id BIGINT REFERENCES agent_containers(id);
      ALTER TABLE turn_dispatches ADD COLUMN IF NOT EXISTS runtime_kind TEXT;
      ALTER TABLE chat_projects ADD COLUMN IF NOT EXISTS is_research_default BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE client_session_turn_tapes ADD COLUMN waive_reason TEXT;
      CREATE TABLE turn_waivers (id BIGSERIAL PRIMARY KEY, user_id BIGINT NOT NULL, turn_key TEXT NOT NULL,
        reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', refunded_credits BIGINT NOT NULL DEFAULT 0,
        record_count INTEGER NOT NULL DEFAULT 0, inbox_message_id BIGINT, applied_at TIMESTAMPTZ,
        UNIQUE (user_id, turn_key))`);
    await pool.query(
      `INSERT INTO sessions_store_migration_state
      (singleton, authority, generation, cutover_id, source_digest, completed_at)
      VALUES (true, 'pg_authoritative', 1, 'proof-cutover', 'proof-digest', $1)`,
      [Date.now()],
    );
    return await run(api.sessionsBackend(pool), pool as Db);
  } finally {
    cleanups.delete(drop);
    await drop();
  }
}

// INC-20261003-BOX-SETTLED-TOOLS-MANUAL-RESUME, live #b6df9aee: a Box Claude
// turn ran Bash and Skill to completion, then the next model call failed with
// ENGINE_ERROR. The master declined automatic recovery as checkpoint_unsafe,
// because Bash never has a gateway effect proof, and the user had to click
// 「从断点继续」. Finalizing such a turn must schedule the automatic checkpoint
// continuation itself, with a short budget, and only when nothing is open.
export async function proveFinalizedTurnRecovery(ctx: BoxProofContext, api: Api, database: unknown): Promise<string[]> {
  const { MODEL } = ctx.fixture;
  return withSessionsBackend(ctx, api, database, async (backend, db) => {
    const uid = 9n;
    const sessionUser = "c:9";
    const settled = [
      { blockId: "toolu_317_bash", toolName: "Bash", inputJson: { command: "git status --short" }, output: "M a.ts", completed: true },
      {
        blockId: "toolu_317_skill",
        toolName: "Skill",
        inputJson: { skill: "v5-selfhost-shared-worktree-deploy-discipline" },
        output: "Launching skill: v5-selfhost-shared-worktree-deploy-discipline",
        completed: true,
      },
    ];
    let turns = 0;
    /** One user turn admitted by the master and its finalized tape, as the gateway uploads it. */
    const finalized = async (
      name: string,
      shape: {
        tools: unknown[];
        errorCode: string;
        status?: string;
        recoveryAttempt?: number;
        text?: string;
        runtimeEvents?: unknown[];
        outputTokens?: number;
        /** Frames still in the live stream of this message when the tape is finalized. */
        liveFrames?: unknown[][];
      },
    ) => {
      const sessionId = `s-ocv5-317-${name}`;
      const clientMessageId = `cm-ocv5-317-${name}`;
      const turnKey = createHash("sha256").update(`ocv5-317:${name}:${++turns}`).digest("hex");
      const admitted = await backend.admitUserTurn({
        uid,
        sessionUserId: sessionUser,
        sessionId,
        clientMessageId,
        agentId: "main",
        model: MODEL,
        requestHash: "h".repeat(64),
        billingRequestId: `brq-${clientMessageId}`,
        dispatchId: randomUUID(),
        ownerId: "conn-A",
        message: {
          id: clientMessageId,
          role: "user",
          text: "refactor the sidebar",
          ts: 1,
          _routing: { model: MODEL, effortLevel: null, teamMode: false },
          ...(shape.recoveryAttempt
            ? {
                _automaticRecovery: true,
                _automaticRecoveryAttempt: shape.recoveryAttempt,
                _automaticRecoveryRootClientMessageId: `cm-ocv5-317-root-${name}`,
              }
            : {}),
        },
      });
      if (admitted.kind !== "admitted") fail(`SETTLED_${name}_NOT_ADMITTED`);
      const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
      if (shape.liveFrames) {
        const sessionKey = `agent:main:webchat:dm:${sessionId}`;
        const streamKey = `legacy:621:${sessionKey}`;
        await db.query(
          `INSERT INTO client_session_live_streams
          (stream_key,session_id,user_id,client_message_id,source,projection_source,terminal_status)
          VALUES ($1,$2,$3,$4,'gateway','live','interrupted')`,
          [streamKey, sessionId, sessionUser, clientMessageId],
        );
        for (const [index, blocks] of shape.liveFrames.entries()) {
          const payload = Buffer.from(JSON.stringify({ type: "outbound.message", clientMessageId, blocks }));
          await db.query(
            `INSERT INTO client_session_live_frames
            (stream_key,source,agent_container_id,session_key,frame_seq,payload,payload_sha256)
            VALUES ($1,'gateway',621,$2,$3,$4,$5)`,
            [streamKey, sessionKey, index + 1, payload, hash(payload)],
          );
        }
      }
      const canonical = Buffer.from(
        JSON.stringify({
          sessionId,
          agentId: "main",
          turnIndex: 1,
          status: shape.status ?? "completed",
          turnKey,
          clientMessageId,
          text: shape.text ?? "API Error: 409",
          tools: shape.tools,
          errorCode: shape.errorCode,
          createdAt: 1_783_950_150_000,
          usage: shape.outputTokens === undefined ? { inputTokens: 6, outputTokens: 872 } : { inputTokens: 0, outputTokens: shape.outputTokens },
          ...(shape.runtimeEvents ? { runtimeEvents: shape.runtimeEvents } : {}),
        }),
        "utf8",
      );
      const partCount = Math.ceil(canonical.length / api.tape.partBytes);
      const base = {
        protocolVersion: api.tape.version,
        sessionId,
        agentId: "main",
        turnIndex: 1,
        status: shape.status ?? "completed",
        turnKey,
        tapeId: hash(`proof-tape\0${turnKey}`),
        tapeSha256: hash(canonical),
        totalBytes: canonical.length,
        partCount,
        createdAt: 1_783_950_150_000,
      };
      for (let partIndex = 0; partIndex < partCount; partIndex++) {
        const bytes = canonical.subarray(partIndex * api.tape.partBytes, (partIndex + 1) * api.tape.partBytes);
        await backend.stageLosslessTurnTapePart(
          sessionUser,
          { ...base, action: "part", partIndex, partSha256: hash(bytes), data: bytes.toString("base64") },
          bytes,
        );
      }
      if ((await backend.finalizeLosslessTurnTape(sessionUser, { ...base, action: "finalize" })).applied !== "finalized") {
        fail(`SETTLED_${name}_NOT_FINALIZED`);
      }
      const jobs = (
        await db.query(
          `SELECT recovery_mode AS mode, semantic_recovery_attempt AS attempt
        FROM turn_recovery_jobs WHERE user_id=$1 AND session_id=$2`,
          [uid.toString(), sessionId],
        )
      ).rows;
      const messages = (await backend.getClientSession(sessionId, sessionUser))?.messages ?? [];
      return {
        jobs: jobs.map((job) => `${String(job.mode)}#${String(job.attempt)}`),
        gaveUp: messages.some((message) => String(message.id).startsWith("m-recovery-giveup-")),
      };
    };
    // the live tape: Bash and Skill finished, then the model call failed
    const live = await finalized("live", { tools: settled, errorCode: "ENGINE_ERROR" });
    if (!isDeepStrictEqual(live.jobs, ["checkpoint#1"]) || live.gaveUp) fail(`SETTLED_LEFT_ON_MANUAL_CARD_${live.jobs.join(",")}`);
    for (const errorCode of ["UPSTREAM_TIMEOUT", "RATE_LIMITED"]) {
      const other = await finalized(errorCode.toLowerCase().replace("_", "-"), { tools: settled, errorCode });
      if (!isDeepStrictEqual(other.jobs, ["checkpoint#1"])) fail(`SETTLED_${errorCode}_${other.jobs.join(",")}`);
    }
    // a tool that never finished keeps the turn on the manual path
    const open = await finalized("open-tool", {
      errorCode: "ENGINE_ERROR",
      status: "interrupted",
      tools: [settled[0], { ...settled[1], output: "", completed: false }],
    });
    if (open.jobs.length !== 0) fail(`SETTLED_OPEN_TOOL_RESUMED_${open.jobs.join(",")}`);
    // losing the runner is not a model-plane failure, and a turn with no tools has nothing to resume over
    const runner = await finalized("runner-lost", { tools: settled, errorCode: "RUNNER_CRASHED" });
    const bare = await finalized("no-tools", { tools: [], errorCode: "ENGINE_ERROR" });
    if (runner.jobs.length !== 0 || bare.jobs.length !== 0) fail("SETTLED_WIDENED_TO_OTHER_FAILURES");
    // the automatic budget is three: the third failure of a lineage shows the card instead of ten bubbles
    const second = await finalized("second-retry", { tools: settled, errorCode: "ENGINE_ERROR", recoveryAttempt: 2 });
    const third = await finalized("third-retry", { tools: settled, errorCode: "ENGINE_ERROR", recoveryAttempt: 3 });
    if (!isDeepStrictEqual(second.jobs, ["checkpoint#3"]) || second.gaveUp) fail(`SETTLED_BUDGET_SECOND_${second.jobs.join(",")}`);
    if (third.jobs.length !== 0 || !third.gaveUp) fail(`SETTLED_BUDGET_THIRD_${third.jobs.join(",")}_${third.gaveUp}`);

    // INC-20261003-BOX-LEFTOVER-TOOL-FRAMES, live #611729fb: the same settled tape, but when the master decided,
    // the live stream of the message still held its tool_use and tool_result frames. Each leftover tool_use was
    // read as an open tool with no id, the turn was declared checkpoint_unsafe and the user got the red card with
    // a manual 「从断点继续」. Leftover frames must pair by id; a block that cannot be paired still blocks.
    type SettledTool = { blockId: string; toolName: string; inputJson: Record<string, unknown>; output: string; completed: boolean };
    const read: SettledTool = { blockId: "toolu_321_read", toolName: "Read", inputJson: { file_path: "a.ts" }, output: "x", completed: true };
    const bash: SettledTool = { blockId: "toolu_321_bash", toolName: "Bash", inputJson: { command: "ls" }, output: "a.ts", completed: true };
    const use = (tool: SettledTool, extra: Record<string, unknown> = {}) => ({
      kind: "tool_use",
      blockId: tool.blockId,
      toolName: tool.toolName,
      inputJson: tool.inputJson,
      ...extra,
    });
    const result = (tool: SettledTool) => ({
      kind: "tool_result",
      blockId: `${tool.blockId}:result`,
      toolUseBlockId: tool.blockId,
      toolName: tool.toolName,
      isError: false,
      output: tool.output,
    });
    const leftover = await finalized("leftover-frames", {
      tools: [read, bash],
      errorCode: "ENGINE_ERROR",
      liveFrames: [
        [{ kind: "tool_use", blockId: read.blockId, toolName: "Read", partial: true }],
        [use(read)],
        [result(read)],
        [{ kind: "text", text: "Quick update: both changes are written." }, use(bash)],
        [result(bash)],
      ],
    });
    if (!isDeepStrictEqual(leftover.jobs, ["checkpoint#1"]) || leftover.gaveUp) {
      fail(`LEFTOVER_FRAMES_LEFT_ON_MANUAL_CARD_${leftover.jobs.join(",")}`);
    }
    // a leftover call whose result never arrived is an open tool: no automatic continuation over it
    const unanswered = await finalized("leftover-open", {
      tools: [read, bash],
      errorCode: "ENGINE_ERROR",
      liveFrames: [[use(read)], [result(read)], [use(bash)]],
    });
    if (unanswered.jobs.length !== 0) fail(`LEFTOVER_OPEN_TOOL_RESUMED_${unanswered.jobs.join(",")}`);

    // INC-20261003-BOX-ANSWERED-EXCHANGE-PROMPT, second half: each automatic 「从断点继续」 failed within a second
    // with the same Box 409 and recorded nothing but Claude Code's own API Error row; the master took every one
    // for a new chance and sent ten in twenty seconds. Such an empty repeat has the short budget of three.
    const empty = (attempt: number, name = "empty-recovery", payload: unknown = { type: "result", is_error: true, num_turns: 1 }) =>
      finalized(`${name}-${attempt}`, {
        tools: [],
        errorCode: "ENGINE_ERROR",
        recoveryAttempt: attempt,
        outputTokens: 0,
        text: 'API Error: 409 {"error":{"code":"BOX_TOOL_RESULT_REQUIRES_LIVE_INVOCATION"}}',
        runtimeEvents: [{ ordinal: 1, observedAt: 1_783_950_170_100, source: "ccb", payload }],
      }); // OCV5-571: the CLI result event varies
    const retried = await empty(2);
    const stopped = await empty(3);
    if (!isDeepStrictEqual(retried.jobs.map((job) => job.split("#")[1]), ["3"]) || stopped.jobs.length !== 0) {
      fail(`ANSWERED_EMPTY_RECOVERY_BUDGET_${retried.jobs.join(",")}_${stopped.jobs.join(",")}`);
    }
    return [
      "[ocv5-317-settled-tools-auto-resume] PASS — a model failure after settled tools schedules the automatic checkpoint continuation",
      "[ocv5-321-leftover-tool-frames] PASS — settled tools whose live frames are still present pair by id and the checkpoint continuation is scheduled",
      await proveEmptyRecoveryCliResult(empty),
    ];
  });
}

export async function proveRefusedRecoveryClosed(ctx: BoxProofContext, api: Api, database: unknown): Promise<string> {
  const { MODEL } = ctx.fixture;
  return withSessionsBackend(ctx, api, database, (backend, db) =>
    refusedRecoveryProof({ backend, db, close: (pool) => api.closeRefusedRecoveryChains(pool), model: MODEL, takeover: true }),
  );
}
