/** Journal-backed Box stream wedge, synthetic turn, output-limit resume, replay-pending, and recovery exchange proofs. */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Api, Db, ReplayLookup } from "../boxIncidentProofFixture.js";
import { type BoxProofContext, fail } from "./context.js";

// INC-20261001-BOX-REJECTED-STREAM-WEDGE: the model called a tool name outside
// this invocation's catalog, egress rejected the stream, the Box CLI answered
// the call itself and finished. The explicit stop then found nothing to stop
// (completed_unsettled) and the journal row stayed inflight/unknown for good:
// every next message of the session was refused ("消息未开始处理") and one
// account slot leaked. The row must settle unbilled from the keeper's proof,
// and production must expose the client's own tool names to the CLI.
export async function proveRejectedStreamWedge(ctx: BoxProofContext, api: Api, db: Db): Promise<string> {
  const {
    BOX_BASH,
    CLI_TOOLS,
    FINAL_ANSWER,
    boxContinuation,
    boxHost,
    call,
    cliInit,
    codeOf,
    echoOf,
    journalRow,
    money,
    must,
    prechecked,
    publishedText,
    spoolOf,
    start,
    stop,
  } = ctx.fixture;
  const who = { uid: 900_000_300n, containerId: 300n, sessionId: "session-wedge" };
  const journal = api.journal(db);
  await db.query("INSERT INTO users(id,email,password_hash,credits) VALUES ($1,'wedge@test.invalid','unused',10000)", [
    who.uid.toString(),
  ]);
  const before = await money(db, who.uid);
  const turnKey = "3".repeat(64);
  await prechecked(api, db, { ...who, requestId: "box-wedge", turnKey });
  // one message with a valid call and a bare, unexposed name that the model then ends as a final answer:
  // rejected, never merged. (Since OCV5-328 the same message ending in tool_use is a legitimate handoff of
  // the exposed call, proveMixedCallTurnCut; tool calls that claim to end the turn are still refused.)
  const mixed = [
    cliInit,
    start("msg_a"),
    ...call("msg_a", 0, "toolu_ok", BOX_BASH),
    ...call("msg_a", 1, "toolu_bad", "Bash", [{ type: "tool_use", id: "toolu_ok", name: BOX_BASH, input: { value: "x" } }]),
    ...stop("end_turn", 3),
  ];
  let stops = 0;
  const host = boxHost(api, spoolOf(mixed), {
    real: {
      journal,
      ...who,
      requestId: "box-wedge",
      turnKey,
      // the CLI already exited by itself: its keeper proof says worker_complete
      proofReason: "worker_complete",
      stopRejectedRun: async (identity) => {
        stops++;
        return api.stopCoordinator(journal, host.target).requestStop(identity);
      },
    },
  });
  const rejected = await codeOf(host.round);
  if (rejected !== "BOX_TOOL_NAME_UNAVAILABLE") fail(`WEDGE_NOT_SETTLED_${rejected}`);
  if (stops !== 1 || host.count.launch !== 1) fail("WEDGE_STOP_OR_LAUNCH_COUNT");
  const row = await journalRow(db, "box-wedge");
  if (
    row?.state !== "aborted" ||
    row.failure_code !== "STREAM_FAILED" ||
    row.credits !== "0" ||
    row.ctx.boxState !== "failed_stopped" ||
    row.ctx.boxStopOutcome !== "rejected_stream" ||
    (row.ctx.boxTerminalProof as { reason?: string } | undefined)?.reason !== "worker_complete"
  ) {
    fail(`WEDGE_ROW_${row?.state}_${String(row?.ctx.boxState)}_${String(row?.ctx.boxStopOutcome)}`);
  }
  if ((await money(db, who.uid)) !== before) fail("WEDGE_BILLED");
  const idle = await journal.readIdleProof({ ...who, turnKey });
  if (idle.status !== "failed" || !isDeepStrictEqual(idle.requestIds, ["box-wedge"])) fail(`WEDGE_IDLE_${idle.status}`);
  // the settled row keeps the keeper's worker_complete proof; cleanup must not take it for corrupt evidence
  const cleanup = (await journal.listRemoteCleanupCandidates(10 as never)) as Array<{ requestId: string }>;
  if (cleanup.some((item) => item.requestId === "box-wedge") || (await journalRow(db, "box-wedge"))?.ctx.boxRemoteCleanupQuarantine !== undefined) {
    fail("WEDGE_QUARANTINED");
  }
  // the user's next message in that session is admitted, launched and answered
  const nextKey = "4".repeat(64);
  await prechecked(api, db, { ...who, requestId: "box-wedge-next", turnKey: nextKey });
  const next = boxHost(api, spoolOf([cliInit, ...FINAL_ANSWER]), {
    capacityWaitMs: 500,
    real: { journal, ...who, requestId: "box-wedge-next", turnKey: nextKey },
  });
  const answered = await must("WEDGE_NEXT_MESSAGE", next.round());
  if (answered.kind !== "final" || !next.sse().includes("done")) fail("WEDGE_NEXT_MESSAGE_NO_ANSWER");
  if ((await journalRow(db, "box-wedge-next"))?.ctx.boxState !== "terminal") fail("WEDGE_NEXT_MESSAGE_NOT_SETTLED");
  // the CLI is launched with the client's own names, so a native "Bash" resolves
  const allowed = next.launchArgs[next.launchArgs.indexOf("--allowedTools") + 1];
  if (allowed !== BOX_BASH) fail(`WEDGE_ALIAS_${allowed}`);
  // The production construction, from `new BoxToolFetch({` to its closing `}) : undefined;` (the
  // options now hold nested objects, e.g. the interactive host, so a no-brace scan stops early).
  const toolFetchAt = api.egressSource.indexOf("new BoxToolFetch({");
  const toolFetchEnd = toolFetchAt < 0 ? -1 : api.egressSource.indexOf("}) : undefined;", toolFetchAt);
  if (toolFetchEnd < 0 || !api.egressSource.slice(toolFetchAt, toolFetchEnd).includes('toolAliasMode: "natural"')) {
    fail("WEDGE_PRODUCTION_ALIAS_MODE");
  }
  // a chain admitted before that release, on the opaque t0 binding, still continues
  const opaqueUse = [start("msg_o"), ...call("msg_o", 0, "toolu_opaque", "mcp__ocbridge__t0"), ...stop("tool_use", 4)];
  const opaque = boxContinuation(
    api,
    [publishedText("toolu_prior", "ok")],
    [echoOf("toolu_prior", "ok"), ...opaqueUse],
    {},
    api.catalogHash(CLI_TOOLS, "opaque"),
  );
  if ((await must("WEDGE_OPAQUE_CHAIN", opaque.round())).kind !== "tool_handoff" || !opaque.sse().includes('"name":"Bash"')) {
    fail("WEDGE_OPAQUE_CHAIN_LOST");
  }
  return "[ocv5-300-rejected-stream-wedge] PASS — a rejected stream whose CLI finished settles unbilled and the next message runs";
}

// INC-20261006-BOX-SYNTHETIC-TURN-HELD, live 2026-10-06 06:51Z (uid 4): Claude
// Code's context compaction asks for 20000 output tokens and forwards the
// user's `max` effort. The Box CLI spent the cap on thinking, wrote its own
// synthetic "Output token limit hit" user turn inside the message and the
// stream was rejected. The row stayed unknown, pinned the session, and every
// later message ended in BOX_CAPACITY_HELD ("消息未开始处理") until someone
// closed it by hand. A rejected stream of that kind settles unbilled and the
// next message runs.
export async function proveSyntheticTurnHeld(ctx: BoxProofContext, api: Api, db: Db): Promise<string> {
  const { FINAL_ANSWER, boxHost, cliInit, codeOf, journalRow, money, must, prechecked, say, spoolOf, start, stop } = ctx.fixture;
  const who = { uid: 900_000_320n, containerId: 320n, sessionId: "session-synthetic-turn" };
  const journal = api.journal(db);
  await db.query("INSERT INTO users(id,email,password_hash,credits) VALUES ($1,'synthetic-turn@test.invalid','unused',10000)", [
    who.uid.toString(),
  ]);
  const before = await money(db, who.uid);
  const turnKey = "5".repeat(64);
  await prechecked(api, db, { ...who, requestId: "box-synthetic-turn", turnKey });
  const nudge = {
    type: "user",
    isSynthetic: true,
    parent_tool_use_id: null,
    message: {
      role: "user",
      content: [{ type: "text", text: "Output token limit hit. Resume directly — no apology, no recap of what you were doing." }],
    },
  };
  const spool = [cliInit, start("msg_a"), nudge, start("msg_b"), ...say("msg_b", 0, "summary"), ...stop("end_turn", 4)];
  let stops = 0;
  const host = boxHost(api, spoolOf(spool), {
    real: {
      journal,
      ...who,
      requestId: "box-synthetic-turn",
      turnKey,
      // the CLI finished by itself: its keeper proof says worker_complete
      proofReason: "worker_complete",
      stopRejectedRun: async (identity) => {
        stops++;
        return api.stopCoordinator(journal, host.target).requestStop(identity);
      },
    },
  });
  const rejected = await codeOf(host.round);
  if (!/^BOX_CLI_COMPACT_/.test(rejected)) fail(`SYNTHETIC_TURN_NOT_REJECTED_${rejected}`);
  if (stops !== 1 || host.count.launch !== 1) fail("SYNTHETIC_TURN_STOP_OR_LAUNCH_COUNT");
  const row = await journalRow(db, "box-synthetic-turn");
  if (
    row?.state !== "aborted" ||
    row.failure_code !== "STREAM_FAILED" ||
    row.credits !== "0" ||
    row.ctx.boxState !== "failed_stopped" ||
    row.ctx.boxStopOutcome !== "rejected_stream" ||
    (row.ctx.boxTerminalProof as { reason?: string } | undefined)?.reason !== "worker_complete"
  ) {
    fail(`SYNTHETIC_TURN_ROW_${row?.state}_${String(row?.ctx.boxState)}_${String(row?.ctx.boxStopOutcome)}`);
  }
  if ((await money(db, who.uid)) !== before) fail("SYNTHETIC_TURN_BILLED");
  const idle = await journal.readIdleProof({ ...who, turnKey });
  if (idle.status !== "failed" || !isDeepStrictEqual(idle.requestIds, ["box-synthetic-turn"])) fail(`SYNTHETIC_TURN_IDLE_${idle.status}`);
  // the user's next message in that session is admitted, launched and answered
  const nextKey = "6".repeat(64);
  await prechecked(api, db, { ...who, requestId: "box-synthetic-turn-next", turnKey: nextKey });
  const next = boxHost(api, spoolOf([cliInit, ...FINAL_ANSWER]), {
    capacityWaitMs: 500,
    real: { journal, ...who, requestId: "box-synthetic-turn-next", turnKey: nextKey },
  });
  const answered = await must("SYNTHETIC_TURN_NEXT_MESSAGE", next.round());
  if (answered.kind !== "final" || !next.sse().includes("done")) fail("SYNTHETIC_TURN_NEXT_MESSAGE_NO_ANSWER");
  if ((await journalRow(db, "box-synthetic-turn-next"))?.ctx.boxState !== "terminal") fail("SYNTHETIC_TURN_NEXT_MESSAGE_NOT_SETTLED");
  return "[inc-20261006-synthetic-turn-held] PASS — a stream with the CLI's own synthetic turn settles unbilled and the next message runs";
}

// INC-20261010-BOX-OUTPUT-LIMIT-RESUME, live 2026-10-10 01:35Z (commercial
// #8bbb12ed, uid 4): the final message spent its whole output cap and stopped
// at max_tokens. Claude Code wrote its own resume turn ("Output token limit
// hit. Resume directly ...") and finished the answer in a new message, but the
// resume turn was rejected as an in-model compaction: the turn showed no reply
// and the answer was dropped. The resumed message joins the visible one, the
// answer reaches the client and both upstream calls are journaled for billing.
export async function proveOutputLimitResume(ctx: BoxProofContext, api: Api, db: Db): Promise<string> {
  const { boxHost, cliInit, journalRow, must, prechecked, say, spoolOf, start, stop } = ctx.fixture;
  const who = { uid: 900_000_368n, containerId: 368n, sessionId: "session-output-limit-resume" };
  const journal = api.journal(db);
  await db.query("INSERT INTO users(id,email,password_hash,credits) VALUES ($1,'output-limit-resume@test.invalid','unused',10000)", [
    who.uid.toString(),
  ]);
  const turnKey = "9".repeat(64);
  await prechecked(api, db, { ...who, requestId: "box-output-limit-resume", turnKey });
  // shape of Claude Code 2.1.296's record in the live spool
  const resume = {
    type: "user",
    isSynthetic: true,
    parent_tool_use_id: null,
    session_id: "12345678-1234-4123-8123-123456789abc",
    uuid: "87654321-4321-4321-8321-cba987654321",
    message: {
      role: "user",
      content: [
        {
          type: "text",
          text:
            "Output token limit hit. Resume directly — no apology, " +
            "no recap of what you were doing. Pick up mid-thought if that is where the cut happened. " +
            "Break remaining work into smaller pieces.",
        },
      ],
    },
  };
  const spool = [
    cliInit,
    start("msg_cut"),
    ...say("msg_cut", 0, "Weighing the two techniques."),
    ...stop("max_tokens", 32000),
    resume,
    { type: "system", subtype: "status", status: "requesting" },
    start("msg_resumed"),
    ...say("msg_resumed", 0, "VLBI is needed for the frame."),
    ...stop("end_turn", 7040),
    { type: "result", subtype: "success", is_error: false, usage: { input_tokens: 20, output_tokens: 39040 } },
  ];
  let stops = 0;
  const host = boxHost(api, spoolOf(spool), {
    real: {
      journal,
      ...who,
      requestId: "box-output-limit-resume",
      turnKey,
      stopRejectedRun: async (identity) => {
        stops++;
        return api.stopCoordinator(journal, host.target).requestStop(identity);
      },
    },
  });
  const answered = await must("OUTPUT_LIMIT_RESUME_ROUND", host.round());
  const sse = host.sse();
  if (answered.kind !== "final") fail(`OUTPUT_LIMIT_RESUME_KIND_${answered.kind}`);
  if (!sse.includes("Weighing the two techniques.") || !sse.includes("VLBI is needed for the frame.")) {
    fail("OUTPUT_LIMIT_RESUME_ANSWER_DROPPED");
  }
  if ((sse.match(/event: message_start/g) ?? []).length !== 1) fail("OUTPUT_LIMIT_RESUME_NOT_ONE_MESSAGE");
  if (sse.includes("max_tokens") || sse.includes("Output token limit")) fail("OUTPUT_LIMIT_RESUME_CUT_VISIBLE");
  if (!/"stop_reason":"end_turn"/.test(sse)) fail("OUTPUT_LIMIT_RESUME_NO_END_TURN");
  if (stops !== 0 || host.count.launch !== 1) fail("OUTPUT_LIMIT_RESUME_STOP_OR_LAUNCH_COUNT");
  const row = await journalRow(db, "box-output-limit-resume");
  const usage = row?.ctx.boxUsage as { inputTokens?: number; outputTokens?: number } | undefined;
  if (row?.ctx.boxState !== "terminal") fail(`OUTPUT_LIMIT_RESUME_ROW_${row?.state}_${String(row?.ctx.boxState)}`);
  if (usage?.inputTokens !== 20 || usage.outputTokens !== 39040) {
    fail(`OUTPUT_LIMIT_RESUME_USAGE_${usage?.inputTokens}_${usage?.outputTokens}`);
  }
  return "[inc-20261010-output-limit-resume] PASS — a message the CLI resumed after max_tokens reaches the client as one answer and both calls are journaled for billing";
}

// INC-20261002-BOX-REPLAY-PENDING-AFTER-CUT, live #2ee979cd: right after the
// turn's tools succeeded the continuation's Box exec stream was cut. The CLI on
// the Box kept going and finished, but CCB's same-request non-streaming retry
// one second later found the call still resolving and got 409
// BOX_REPLAY_PENDING ("任务执行失败"). The retry must keep looking, read-only,
// until the real result is ready. A cut continuation whose CLI ran on to a
// tool call nobody received must not pin the session either.
export async function proveReplayPendingAfterCut(ctx: BoxProofContext, api: Api, db: Db): Promise<string> {
  const {
    BOX_BASH,
    BRIDGE_CALL,
    CLI_MODEL,
    FINAL_ANSWER,
    MODEL,
    boxHost,
    boxTurn,
    call,
    cliInit,
    codeOf,
    echoOf,
    journalRow,
    money,
    must,
    prechecked,
    spoolOf,
    start,
    stop,
  } = ctx.fixture;
  const journal = api.journal(db);
  const root = mkdtempSync(join(tmpdir(), "ocv5-308-replay-"));
  try {
    const store = api.replayStore(join(root, "state"));
    const who = { uid: 900_000_306n, containerId: 306n, sessionId: "session-cut" };
    await db.query("INSERT INTO users(id,email,password_hash,credits) VALUES ($1,'cut@test.invalid','unused',10000)", [
      who.uid.toString(),
    ]);
    const turn = boxTurn(api, db, journal, who, "box-cut", "6".repeat(64), store.write);
    await turn.first();
    turn.cut.active = true;
    const cutResponse = await turn.next("box-cut-2");
    if ((await codeOf(() => cutResponse.text())) !== "BOX_EXEC_HTTP_500") fail("REPLAY_CONTINUATION_NOT_CUT");
    turn.cut.active = false;
    if ((await journalRow(db, "box-cut-2"))?.ctx.boxState !== "unknown") fail("REPLAY_LEAF_NOT_UNKNOWN");
    // the CLI is still working: it has echoed the tool result and the model has not answered yet
    turn.host.write([echoOf("toolu_good_1", "ok")]);
    // CCB's fallback: the same request without the stream key. The lookup is egress's own
    // composition (find, re-observe an unknown detached call read-only, find again).
    const retry = {
      uid: who.uid,
      canonicalModel: MODEL,
      upstreamModel: CLI_MODEL,
      canonicalBody: { ...turn.answer("box-cut-2").canonicalBody, stream: false },
    };
    const deps = { journal, readMessage: store.read };
    let lookups = 0;
    const lookup = async (): Promise<ReplayLookup> => {
      lookups++;
      const found = await api.findReplay(retry, deps);
      if (found.kind !== "pending" || found.identity?.state !== "unknown" || !found.identity.rootLaunchPermit) return found;
      await api.observeUnknown(
        { identity: found.identity, canonicalBody: retry.canonicalBody, upstreamModel: CLI_MODEL },
        { journal, writeMessage: store.write, resolveTarget: async () => turn.host.target, budgetMs: 1000 },
      );
      return api.findReplay(retry, deps);
    };
    const first = await lookup();
    if (first.kind !== "pending") fail(`REPLAY_FIRST_LOOKUP_${first.kind}`);
    setTimeout(() => turn.host.write(FINAL_ANSWER), 30);
    const replayed = await api.waitReplay(first, lookup, {
      budgetMs: 20_000,
      intervalMs: 100,
      signal: new AbortController().signal,
    });
    if (replayed.kind !== "ready" || !replayed.response) fail(`REPLAY_STILL_${replayed.kind}`);
    const message = (await replayed.response.json()) as { content?: Array<{ text?: string }> };
    if (message.content?.[0]?.text !== "done") fail("REPLAY_NOT_THE_REAL_RESULT");
    if (turn.host.count.launch !== 1) fail("REPLAY_RELAUNCHED");
    if ((await journalRow(db, "box-cut-2"))?.ctx.boxState !== "terminal") fail("REPLAY_LEAF_NOT_SETTLED");
    // production waits 240s in 3s steps, inside CCB's 300s fallback timeout, and the handler uses it
    const wait = /pendingWait: \{ budgetMs: ([0-9_]+), intervalMs: ([0-9_]+) \}/.exec(api.egressSource);
    const budgetMs = Number(wait?.[1]?.replaceAll("_", ""));
    const intervalMs = Number(wait?.[2]?.replaceAll("_", ""));
    if (!(budgetMs >= 120_000 && budgetMs < 300_000 && intervalMs >= 1000 && intervalMs <= 10_000)) fail("REPLAY_PRODUCTION_WAIT");
    const waitPattern = /replay\.kind === ['"]pending['"] && pendingWait\)[\s\S]{0,400}waitForBoxReplay\(replay, lookupReplay,\s*\{\s*\.\.\.pendingWait/;
    const preflightPath = join(ctx.candidate, "packages/commercial/src/http/proxy/proxyBoxPreflight.ts");
    const preflightWired =
      existsSync(preflightPath) &&
      api.proxySource.includes("proxyBoxPreflight.js") &&
      api.proxySource.includes("runBoxPreflightStages(") &&
      waitPattern.test(readFileSync(preflightPath, "utf8"));
    if (!waitPattern.test(api.proxySource) && !preflightWired) {
      fail("REPLAY_HANDLER_NOT_WAITING");
    }
    let clock = 0;
    let polls = 0;
    const still = await api.waitReplay(
      { kind: "pending" },
      async () => {
        polls++;
        return { kind: "pending" };
      },
      {
        budgetMs,
        intervalMs,
        signal: new AbortController().signal,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      },
    );
    if (still.kind !== "pending" || clock > budgetMs || polls !== Math.floor(budgetMs / intervalMs) + 1) {
      fail("REPLAY_WAIT_UNBOUNDED"); // OCV5-620 final lookup
    }
    const gone = new AbortController();
    gone.abort();
    await api.waitReplay(
      { kind: "pending" },
      async () => {
        polls = -1;
        return { kind: "ready" };
      },
      { budgetMs, intervalMs, signal: gone.signal, now: () => 0, sleep: async () => {} },
    );
    if (polls === -1) fail("REPLAY_WAITED_FOR_GONE_CLIENT");

    // a cut continuation whose CLI ran on to another tool call and exited: nobody can receive that
    // call, so the unknown leaf is closed unbilled and the session is released
    const stuck = { uid: 900_000_307n, containerId: 307n, sessionId: "session-cut-unseen" };
    await db.query("INSERT INTO users(id,email,password_hash,credits) VALUES ($1,'unseen@test.invalid','unused',10000)", [
      stuck.uid.toString(),
    ]);
    const before = await money(db, stuck.uid);
    const unseen = boxTurn(api, db, journal, stuck, "box-unseen", "7".repeat(64), store.write);
    await unseen.first();
    unseen.cut.active = true;
    await codeOf(async () => (await unseen.next("box-unseen-2")).text());
    unseen.cut.active = false;
    unseen.host.write([
      echoOf("toolu_good_1", "ok"),
      start("msg_c", 30, 5),
      ...call("msg_c", 0, "toolu_unseen", BOX_BASH),
      ...stop("tool_use", 9, 30),
    ]);
    const sweeper = api.cleanupWorker({
      journal,
      writeRecoveryMessage: store.write,
      resolver: { resolve: async () => unseen.host.target },
    });
    const swept = await sweeper.reconcileStoppedFailures();
    const leaf = await journalRow(db, "box-unseen-2");
    const parent = await journalRow(db, "box-unseen-1");
    if (
      swept.recovered !== 1 ||
      leaf?.state !== "aborted" ||
      leaf.credits !== "0" ||
      leaf.ctx.boxState !== "failed_stopped" ||
      leaf.ctx.boxStopOutcome !== "rejected_stream" ||
      parent?.ctx.boxState !== "failed_stopped"
    ) {
      fail(`REPLAY_UNSEEN_LEAF_${swept.recovered}_${leaf?.state}_${String(leaf?.ctx.boxState)}_${String(parent?.ctx.boxState)}`);
    }
    if ((await money(db, stuck.uid)) !== before) fail("REPLAY_UNSEEN_BILLED");
    const idle = await journal.readIdleProof({ ...stuck, turnKey: "7".repeat(64) });
    if (idle.status !== "failed") fail(`REPLAY_UNSEEN_IDLE_${idle.status}`);
    await prechecked(api, db, { ...stuck, requestId: "box-unseen-next", turnKey: "8".repeat(64) });
    const nextMessage = boxHost(api, spoolOf([cliInit, ...FINAL_ANSWER]), {
      capacityWaitMs: 500,
      real: { journal, ...stuck, accountId: stuck.containerId, requestId: "box-unseen-next", turnKey: "8".repeat(64) },
    });
    if ((await must("REPLAY_UNSEEN_NEXT_MESSAGE", nextMessage.round())).kind !== "final") fail("REPLAY_UNSEEN_NEXT_MESSAGE");
    // a first round left unknown with a handoff in its spool is a different shape and stays held
    const held = { uid: 900_000_308n, containerId: 308n, sessionId: "session-first-held" };
    await db.query("INSERT INTO users(id,email,password_hash,credits) VALUES ($1,'held@test.invalid','unused',10000)", [
      held.uid.toString(),
    ]);
    await prechecked(api, db, { ...held, requestId: "box-held-1", turnKey: "9".repeat(64) });
    const firstHeld = boxHost(api, spoolOf([cliInit, ...BRIDGE_CALL]), {
      pendingRead: () => {
        throw api.transportError("BOX_EXEC_HTTP_500");
      },
      real: { journal, ...held, accountId: held.containerId, requestId: "box-held-1", turnKey: "9".repeat(64) },
    });
    if ((await codeOf(firstHeld.round)) !== "BOX_EXEC_HTTP_500") fail("REPLAY_FIRST_ROUND_NOT_CUT");
    const again = await api
      .cleanupWorker({ journal, writeRecoveryMessage: store.write, resolver: { resolve: async () => firstHeld.target } })
      .reconcileStoppedFailures();
    if ((await journalRow(db, "box-held-1"))?.ctx.boxState !== "unknown" || again.recovered !== 0) {
      fail("REPLAY_FIRST_ROUND_HANDOFF_RELEASED");
    }
    return "[ocv5-306-replay-pending-after-cut] PASS — a retry waits for the still-finishing Box call and replays its real result";
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// INC-20261001-BOX-RECOVERED-TOOL-EXCHANGE, live #aacd65f7: a Box turn failed
// after it had handed tool calls to the client. The server's recovery turns
// ("从断点继续 / 重新尝试") resent the same tool results under a new turn key; a
// continuation can only bind to its own dispatch, so each one was 409
// BOX_TOOL_OWNER_UNKNOWN ("任务执行失败"), while the first dispatch's CLI kept
// waiting and held the session's slot. The recovery must stop that orphan the
// way a user Stop does and continue the exchange as one fresh invocation.
export async function proveRecoveredToolExchange(ctx: BoxProofContext, api: Api, db: Db): Promise<string> {
  const { FINAL_ANSWER, boxTurn, cliInit, codeOf, journalRow, must, prechecked, spoolOf } = ctx.fixture;
  const journal = api.journal(db);
  // each user has one dispatch that has ended and one that is still running
  const endedOf = (uid: bigint) => `11111111-1111-4111-8111-${uid.toString().padStart(12, "0")}`;
  const runningOf = (uid: bigint) => `22222222-2222-4222-8222-${uid.toString().padStart(12, "0")}`;
  const user = async (uid: bigint, label: string) => {
    await db.query("INSERT INTO users(id,email,password_hash,credits) VALUES ($1,$2,'unused',10000)", [
      uid.toString(),
      `${label}@test.invalid`,
    ]);
    await db.query(`INSERT INTO turn_dispatches VALUES ($1,$3,'terminal'),($2,$3,'running')`, [
      endedOf(uid),
      runningOf(uid),
      uid.toString(),
    ]);
  };
  const who = { uid: 900_000_304n, containerId: 304n, sessionId: "session-recover" };
  await user(who.uid, "recover");
  // the turn whose dispatch has ended; its CLI is parked waiting for the tool result
  const turn = boxTurn(api, db, journal, who, "box-rec", "a".repeat(64), undefined, {
    dispatchId: endedOf(who.uid),
    nextSpool: spoolOf([cliInit, ...FINAL_ANSWER]),
  });
  await turn.first();
  // the recovery turn: the same tool result, another turn key
  const recovered = await must("RECOVERED_EXCHANGE_REJECTED", turn.next("box-rec-2", "b".repeat(64), runningOf(who.uid)));
  const sse = await must("RECOVERED_EXCHANGE_STREAM", recovered.text());
  if (recovered.status !== 200 || !sse.includes("done")) fail("RECOVERED_EXCHANGE_NO_ANSWER");
  if (turn.host.count.stop !== 1 || turn.host.count.launch !== 2) {
    fail(`RECOVERED_EXCHANGE_STOP_${turn.host.count.stop}_LAUNCH_${turn.host.count.launch}`);
  }
  const orphan = await journalRow(db, "box-rec-1");
  const fresh = await journalRow(db, "box-rec-2");
  if (
    orphan?.ctx.boxState !== "failed_stopped" ||
    orphan.ctx.boxRecoveredBy !== "box-rec-2" ||
    (orphan.ctx.boxTerminalProof as { reason?: string } | undefined)?.reason !== "keeper_stopped"
  ) {
    fail(`RECOVERED_ORPHAN_${String(orphan?.ctx.boxState)}_${String(orphan?.ctx.boxRecoveredBy)}`);
  }
  if (fresh?.ctx.boxState !== "terminal" || fresh.ctx.boxRunNonce === orphan.ctx.boxRunNonce) fail("RECOVERED_NOT_A_FRESH_RUN");
  // the fresh CLI gets the whole exchange as history and Claude Code's own resume sentence as its prompt
  const run = `/tmp/ocv5-289-run-${String(fresh.ctx.boxRunNonce)}`;
  const stdin = turn.host.files.get(`${run}/stdin.jsonl`)?.toString("utf8") ?? "";
  const history = [...turn.host.files]
    .filter(([path]) => path.endsWith(".jsonl") && !path.startsWith(run))
    .map(([, raw]) => raw.toString("utf8"))
    .join("\n");
  if (!stdin.includes("Continue from where you left off.") || stdin.includes("toolu_good_1")) fail("RECOVERED_PROMPT");
  if (!history.includes('"tool_use"') || !history.includes('"tool_result"') || (history.match(/toolu_good_1/g) ?? []).length !== 2) {
    fail("RECOVERED_HISTORY");
  }
  // a second recovery of the same exchange never starts another paid run
  const again = await codeOf(async () => (await turn.next("box-rec-3", "c".repeat(64), runningOf(who.uid))).text());
  if (again !== "BOX_RESUME_IN_PROGRESS" || turn.host.count.launch !== 2) fail(`RECOVERED_TWICE_${again}`);

  // an exchange whose dispatch is still running belongs to its live owner
  const liveUser = { uid: 900_000_305n, containerId: 305n, sessionId: "session-live-owner" };
  await user(liveUser.uid, "live-owner");
  const live = boxTurn(api, db, journal, liveUser, "box-live", "a".repeat(64), undefined, { dispatchId: runningOf(liveUser.uid) });
  await live.first();
  const refused = await codeOf(async () => (await live.next("box-live-2", "b".repeat(64), runningOf(liveUser.uid))).text());
  if (
    refused !== "BOX_TOOL_OWNER_UNKNOWN" ||
    live.host.count.stop !== 0 ||
    live.host.count.launch !== 1 ||
    (await journalRow(db, "box-live-1"))?.ctx.boxState !== "handoff"
  ) {
    fail(`RECOVERED_LIVE_OWNER_${refused}`);
  }
  // a stop that cannot be proven keeps the rejection and gives the exchange back
  const unproven = { uid: 900_000_309n, containerId: 309n, sessionId: "session-unproven-stop" };
  await user(unproven.uid, "unproven");
  const parked = boxTurn(api, db, journal, unproven, "box-park", "a".repeat(64), undefined, {
    dispatchId: endedOf(unproven.uid),
    stopIgnored: true,
  });
  await parked.first();
  const kept = await codeOf(async () => (await parked.next("box-park-2", "b".repeat(64), runningOf(unproven.uid))).text());
  const parkedRow = await journalRow(db, "box-park-1");
  if (kept !== "BOX_TOOL_OWNER_UNKNOWN" || parked.host.count.launch !== 1 || parkedRow?.ctx.boxRecoveredBy !== undefined) {
    fail(`RECOVERED_UNPROVEN_STOP_${kept}_${String(parkedRow?.ctx.boxRecoveredBy)}`);
  }
  // a recovery that claimed the exchange and ended before it was ever admitted does not keep it
  const stale = { uid: 900_000_311n, containerId: 311n, sessionId: "session-stale-claim" };
  await user(stale.uid, "stale-claim");
  const abandoned = boxTurn(api, db, journal, stale, "box-stale", "a".repeat(64), undefined, {
    dispatchId: endedOf(stale.uid),
    nextSpool: spoolOf([cliInit, ...FINAL_ANSWER]),
  });
  await abandoned.first();
  await prechecked(api, db, { ...stale, requestId: "box-stale-2", turnKey: "b".repeat(64), dispatchId: runningOf(stale.uid) });
  if ((await journal.claimOrphanRecovery({ requestId: "box-stale-1", uid: stale.uid, by: "box-stale-2" } as never)) !== true) {
    fail("RECOVERED_STALE_SETUP");
  }
  await db.query("UPDATE request_finalize_journal SET state='aborted' WHERE request_id='box-stale-2'");
  const takeover = await must("RECOVERED_STALE_CLAIM_KEPT", abandoned.next("box-stale-3", "c".repeat(64), runningOf(stale.uid)));
  if (
    !(await must("RECOVERED_STALE_CLAIM_STREAM", takeover.text())).includes("done") ||
    (await journalRow(db, "box-stale-1"))?.ctx.boxRecoveredBy !== "box-stale-3"
  ) {
    fail("RECOVERED_STALE_CLAIM_NOT_TAKEN");
  }
  // an exchange the user is stopping is the user's: the recovery neither claims nor continues it
  const stopping = { uid: 900_000_310n, containerId: 310n, sessionId: "session-user-stop" };
  await user(stopping.uid, "user-stop");
  const pressed = boxTurn(api, db, journal, stopping, "box-stop", "a".repeat(64), undefined, { dispatchId: endedOf(stopping.uid) });
  await pressed.first();
  await journal.recordUserCancelIntent({
    requestId: "box-stop-1",
    uid: stopping.uid,
    accountId: stopping.containerId,
    runNonce: pressed.host.runNonce,
    leaseEpoch: pressed.host.leaseEpoch,
  } as never);
  const yielded = await codeOf(async () => (await pressed.next("box-stop-2", "b".repeat(64), runningOf(stopping.uid))).text());
  if (
    yielded !== "BOX_TOOL_OWNER_UNKNOWN" ||
    pressed.host.count.stop !== 0 ||
    pressed.host.count.launch !== 1 ||
    (await journalRow(db, "box-stop-1"))?.ctx.boxRecoveredBy !== undefined
  ) {
    fail(`RECOVERED_USER_STOP_${yielded}`);
  }
  return "[ocv5-304-recovered-tool-exchange] PASS — a recovery turn stops the orphaned run and continues its tool exchange once";
}
