/** Gateway continuation-reject, config-changed, and idle-compaction session release proofs. */
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Body, Db } from "../boxIncidentProofFixture.js";
import { type BoxProofContext, egressInternalRoutes, fail, gatewaySession, submitMessage } from "./context.js";

// INC-20261003-BOX-REJECT-BLOCKS-NEXT-MESSAGE, live #72191544: egress refused a
// continuation with a deterministic 409 before any Box call. Claude Code ended
// the turn on it, but the Box CLI that had handed off the tool calls stayed
// parked waiting for their results. Its idle proof stayed pending, so every
// next message of the session was refused ("消息未开始处理") until the CLI timed
// out hours later. The gateway must settle that turn like a browser Stop.
export async function proveRejectBlocksNextMessage(ctx: BoxProofContext, api: Api, db: Db): Promise<string> {
  const { FINAL_ANSWER, MODEL, boxHost, boxTurn, cliInit, codeOf, journalRow, must, prechecked, spoolOf, text } = ctx.fixture;
  const journal = api.journal(db);
  const who = { uid: 900_000_315n, containerId: 315n, sessionId: "session-reject" };
  const turnKey = "5".repeat(64);
  await db.query("INSERT INTO users(id,email,password_hash,credits) VALUES ($1,'reject@test.invalid','unused',10000)", [
    who.uid.toString(),
  ]);
  const turn = boxTurn(api, db, journal, who, "box-rej", turnKey);
  await turn.first();
  // a continuation egress refuses deterministically while this turn's CLI still waits for the result: a
  // malformed exchange (text before the result). OCV5-377: text after a paired result no longer refuses
  // anything (proveWaitingHandoffSuperseded), so the refusal this proof needs comes from a malformed shape.
  const answer = turn.answer("box-rej-2").canonicalBody as Body;
  const refused = {
    ...answer,
    messages: [
      ...(answer.messages as unknown[]).slice(0, 2),
      { role: "user", content: [text("and now deploy it"), { type: "tool_result", tool_use_id: "toolu_good_1", content: "ok" }] },
    ],
  };
  await prechecked(api, db, { ...who, requestId: "box-rej-2", turnKey });
  const sent = turn.answer("box-rej-2");
  const code = await codeOf(async () =>
    (
      await turn.service.fetch({
        ...sent,
        canonicalBody: refused,
        init: { method: "POST", body: JSON.stringify({ ...(JSON.parse(sent.init.body) as Body), messages: refused.messages }) },
      })
    ).text(),
  );
  if (!/^BOX_[A-Z0-9_]+$/.test(code) || turn.host.count.launch !== 1) fail(`REJECT_NOT_REFUSED_${code}`);
  // egress answers it with these bytes; Claude Code ends the turn with them as its error result
  let wire = "";
  api.jsonError(
    {
      headersSent: false,
      writeHead: () => {},
      setHeader: () => {},
      end: (body: string) => {
        wire = body;
      },
    },
    409,
    code,
    "continuation rejected",
    "dc1551b789864b0500d6bd581ffd538b",
  );
  if (!wire.includes(code)) fail("REJECT_WIRE_BODY");
  const routes = await egressInternalRoutes(ctx, api, journal, who, turn.host.target);
  const dir = api.home;
  const counters = { submits: 0, shutdowns: 0 };
  const session = gatewaySession(api, "reject-session", counters);
  // the turn's own submit left the session's idle candidate, as for every Box native turn
  api.idle.writeIdleCandidate(dir, { v: 1, sessionKey: session.sessionKey, sessionId: who.sessionId, turnKey });
  try {
    if ((await api.fetchIdleProof({ sessionId: who.sessionId, turnKey })).status !== "pending") fail("REJECT_NOT_PARKED");
    // while the Box turn is parked, a message to this session is refused: the incident
    if ((await submitMessage(api, session)) !== "IDLE_RECOVERY_PENDING") fail("REJECT_PARKED_TURN_DID_NOT_BLOCK");
    const runner = Object.assign(new EventEmitter(), {
      model: MODEL,
      sessionId: who.sessionId,
      setConsultTurn: () => {},
      submit: async () => {},
      interrupt: () => true,
    });
    const adapter = api.ccbAdapter(runner);
    const ccbTurn = adapter.submitTurn({
      input: "run it",
      turnKey,
      onEvent: () => {},
      sessionTotals: { totalCostUSD: 0, turns: 0 },
      toolUseIdToName: new Map(),
    });
    await ccbTurn.submitted;
    runner.emit("message", { type: "result", subtype: "success", is_error: true, result: `API Error: 409 ${wire}` });
    if ((await ccbTurn.summary)?.isError !== true) fail("REJECT_TURN_NOT_ENDED");
    await routes.settled("/internal/box/stop");
    if (routes.calls.filter((path) => path === "/internal/box/stop").length !== 1) {
      fail(`REJECT_PARKED_TURN_NOT_STOPPED_${routes.calls.join(",")}`);
    }
    const parked = await journalRow(db, "box-rej-1");
    if (parked?.ctx.boxState !== "failed_stopped" || turn.host.count.stop !== 1) fail(`REJECT_ROW_${String(parked?.ctx.boxState)}`);
    // what the session's idle candidate waits for, read the way the gateway reads it
    const idle = await api.fetchIdleProof({ sessionId: who.sessionId, turnKey });
    if (idle.status !== "failed") fail(`REJECT_IDLE_${idle.status}`);
    // the next message is admitted by submit(): the candidate is cleared, nothing is compacted
    if ((await submitMessage(api, session)) !== "admitted") fail("REJECT_NEXT_MESSAGE_STILL_BLOCKED");
    if (api.idle.readIdleCandidate(dir, session.sessionKey) !== undefined || counters.submits !== 0) fail("REJECT_CANDIDATE_KEPT");
    if ((await submitMessage(api, session)) !== "admitted") fail("REJECT_NEXT_MESSAGE_BLOCKED_AGAIN");
    // a transient Box answer of the same shape is not a continuation reject and stops nothing
    const other = api.ccbAdapter(runner);
    const otherTurn = other.submitTurn({
      input: "run it",
      turnKey: "e".repeat(64),
      onEvent: () => {},
      sessionTotals: { totalCostUSD: 0, turns: 0 },
      toolUseIdToName: new Map(),
    });
    await otherTurn.submitted;
    runner.emit("message", {
      type: "result",
      subtype: "success",
      is_error: true,
      result:
        'API Error: 409 {"error":{"code":"BOX_REPLAY_PENDING","message":"previous Box call still resolving"},"request_id":"x"}',
    });
    await otherTurn.summary;
    await routes.settled("/internal/box/stop");
    if (routes.calls.filter((path) => path === "/internal/box/stop").length !== 1) fail("REJECT_TRANSIENT_STOPPED");
  } finally {
    await routes.close();
  }
  // and egress admits, launches and answers it
  await prechecked(api, db, { ...who, requestId: "box-rej-next", turnKey: "d".repeat(64) });
  const next = boxHost(api, spoolOf([cliInit, ...FINAL_ANSWER]), {
    capacityWaitMs: 500,
    real: { journal, ...who, accountId: who.containerId, requestId: "box-rej-next", turnKey: "d".repeat(64) },
  });
  if ((await must("REJECT_NEXT_MESSAGE", next.round())).kind !== "final" || !next.sse().includes("done")) {
    fail("REJECT_NEXT_MESSAGE_NO_ANSWER");
  }
  return "[ocv5-315-reject-blocks-next-message] PASS — a rejected continuation stops the parked Box turn and the next message passes submit";
}

// INC-20261017-CONFIG-CHANGE-PINS-BOX-SESSION, live #49fab402 (commercial uid 4):
// a catalog change bumped the global model security epoch mid-turn. The next
// continuation never reached Box: egress' authority gate answered it 409
// MODEL_CONFIG_CHANGED_RETRY_TURN. Claude Code ended the turn, the handed-off
// Box CLI stayed parked, and every next message of the session was refused
// ("消息未开始处理") until the 4 h deadline. That reject must stop it as well.
export async function proveConfigChangedBlocksNextMessage(ctx: BoxProofContext, api: Api, db: Db): Promise<string> {
  const { MODEL, boxTurn, journalRow } = ctx.fixture;
  const journal = api.journal(db);
  const who = { uid: 900_000_486n, containerId: 486n, sessionId: "session-config-changed" };
  const turnKey = "4860".repeat(16);
  await db.query("INSERT INTO users(id,email,password_hash,credits) VALUES ($1,'config-changed@test.invalid','unused',10000)", [
    who.uid.toString(),
  ]);
  const turn = boxTurn(api, db, journal, who, "box-cfg", turnKey);
  await turn.first();
  // the gate's own reject, serialized the way /v1/messages answers it
  const reject = api.gateReject("config_changed", "epoch drift (bridge): token=225 snapshot=226");
  let wire = "";
  api.jsonError(
    {
      headersSent: false,
      writeHead: () => {},
      setHeader: () => {},
      end: (body: string) => {
        wire = body;
      },
    },
    reject.status,
    reject.code,
    reject.clientMessage,
    "49fab4020000000000000000000000ff",
  );
  if (reject.status !== 409 || !wire.includes("MODEL_CONFIG_CHANGED_RETRY_TURN")) fail(`CONFIG_WIRE_${reject.status}`);
  const routes = await egressInternalRoutes(ctx, api, journal, who, turn.host.target);
  const dir = api.home;
  const counters = { submits: 0, shutdowns: 0 };
  const session = gatewaySession(api, "config-changed-session", counters);
  api.idle.writeIdleCandidate(dir, { v: 1, sessionKey: session.sessionKey, sessionId: who.sessionId, turnKey });
  try {
    if ((await api.fetchIdleProof({ sessionId: who.sessionId, turnKey })).status !== "pending") fail("CONFIG_NOT_PARKED");
    if ((await submitMessage(api, session)) !== "IDLE_RECOVERY_PENDING") fail("CONFIG_PARKED_TURN_DID_NOT_BLOCK");
    const runner = Object.assign(new EventEmitter(), {
      model: MODEL,
      sessionId: who.sessionId,
      setConsultTurn: () => {},
      submit: async () => {},
      interrupt: () => true,
    });
    const adapter = api.ccbAdapter(runner);
    const ccbTurn = adapter.submitTurn({
      input: "continue",
      turnKey,
      onEvent: () => {},
      sessionTotals: { totalCostUSD: 0, turns: 0 },
      toolUseIdToName: new Map(),
    });
    await ccbTurn.submitted;
    runner.emit("message", { type: "result", subtype: "success", is_error: true, result: `API Error: 409 ${wire}` });
    if ((await ccbTurn.summary)?.isError !== true) fail("CONFIG_TURN_NOT_ENDED");
    await routes.settled("/internal/box/stop");
    if (routes.calls.filter((path) => path === "/internal/box/stop").length !== 1) {
      fail(`CONFIG_PARKED_TURN_NOT_STOPPED_${routes.calls.join(",")}`);
    }
    const parked = await journalRow(db, "box-cfg-1");
    if (parked?.ctx.boxState !== "failed_stopped" || turn.host.count.stop !== 1) fail(`CONFIG_ROW_${String(parked?.ctx.boxState)}`);
    const idle = await api.fetchIdleProof({ sessionId: who.sessionId, turnKey });
    if (idle.status !== "failed") fail(`CONFIG_IDLE_${idle.status}`);
    if ((await submitMessage(api, session)) !== "admitted") fail("CONFIG_NEXT_MESSAGE_STILL_BLOCKED");
    if (api.idle.readIdleCandidate(dir, session.sessionKey) !== undefined || counters.submits !== 0) fail("CONFIG_CANDIDATE_KEPT");
  } finally {
    await routes.close();
  }
  return "[ocv5-486-config-change-pins-box-session] PASS — a config-changed continuation reject stops the parked Box turn and the next message passes submit";
}

// INC-20261003-BOX-IDLE-NO-SUMMARY-STRANDS-SESSION: a session's idle compaction
// was dispatched; CCB's compact fallback request carried `temperature: 1`,
// egress refused it (BOX_PARAMETER_UNMAPPED) and CCB ended the idle turn
// normally with no summary. The runner was never shut down, the idle op had no
// shutdown evidence, its not_found proof could never settle it, and every
// message of the session was refused ("消息未开始处理") until an operator reset;
// recreating the container did not help.
export async function proveIdleNoSummary(ctx: BoxProofContext, api: Api, db: Db): Promise<string> {
  const { MODEL, boxHost, cliInit, must, prechecked, say, spoolOf, start, stop } = ctx.fixture;
  const journal = api.journal(db);
  const root = mkdtempSync(join(tmpdir(), "ocv5-308-idle-"));
  const who = { uid: 900_000_319n, containerId: 319n, sessionId: "session-idle" };
  const sourceTurn = "1".repeat(64);
  await db.query("INSERT INTO users(id,email,password_hash,credits) VALUES ($1,'idle@test.invalid','unused',10000)", [
    who.uid.toString(),
  ]);
  const store = api.replayStore(join(root, "state"));
  // the source turn: a finished Box turn whose context is large enough to need compaction
  const large = [
    start("msg_big", 400_000),
    ...say("msg_big", 0, "done"),
    ...stop("end_turn", 4, 400_000),
    { type: "result", subtype: "success", is_error: false, usage: { input_tokens: 400_000, output_tokens: 4 } },
  ];
  await prechecked(api, db, { ...who, requestId: "box-idle-src", turnKey: sourceTurn });
  const source = boxHost(api, spoolOf([cliInit, ...large]), {
    real: { journal, ...who, accountId: who.containerId, requestId: "box-idle-src", turnKey: sourceTurn },
  });
  if ((await must("IDLE_SOURCE_TURN", api.firstRound({ ...source.call, emit: () => {} }, { ...source.deps, writeMessage: store.write }))).kind !== "final") {
    fail("IDLE_SOURCE_TURN");
  }
  // the proxy's billing finalizer commits a settled row
  await db.query("UPDATE request_finalize_journal SET state='committed' WHERE request_id='box-idle-src'");
  // OCV5-660: default 1 is accepted; nondefault refusal still proves recovery with no egress row.
  if (
    api.gate({ model: MODEL, stream: true, max_tokens: 64, temperature: 0.2, messages: [{ role: "user", content: "summarize the conversation" }] }, true) !==
    "BOX_PARAMETER_UNMAPPED"
  ) {
    fail("IDLE_COMPACT_FALLBACK_ADMITTED");
  }
  const routes = await egressInternalRoutes(ctx, api, journal, who, source.target, store.read);
  const dir = api.home;
  const counters = { submits: 0, shutdowns: 0 };
  /** A message arrives for the session. */
  const submit = (sessionKey: string, shutdown?: () => Promise<void>) =>
    submitMessage(api, gatewaySession(api, sessionKey, counters, shutdown));
  try {
    const proof = (await api.fetchIdleProof({ sessionId: who.sessionId, turnKey: sourceTurn })) as {
      status: string;
      revision?: string;
      compactRequired?: boolean;
    };
    if (proof.status !== "terminal" || proof.compactRequired !== true || !proof.revision) fail(`IDLE_SOURCE_PROOF_${proof.status}`);
    const revision = proof.revision;
    // OCV5-755: by default the next message no longer dispatches the idle turn; it is deferred to the
    // pre-expiry timer. The message passes at once, nothing is dispatched and no candidate is left.
    const deferredKey = "idle-deferred";
    api.idle.writeIdleCandidate(dir, { v: 1, sessionKey: deferredKey, sessionId: who.sessionId, turnKey: sourceTurn });
    if ((await submit(deferredKey)) !== "admitted") fail("IDLE_DEFERRED_BLOCKS_NEXT_MESSAGE");
    if (
      counters.submits !== 0 ||
      api.idle.readIdleCandidate(dir, deferredKey) !== undefined ||
      api.idle.readIdleOp(dir, deferredKey, revision) !== undefined
    ) {
      fail("IDLE_DEFERRED_DISPATCHED");
    }
    // The incident below drives the dispatch and settlement path itself. Production reaches it from the
    // pre-expiry timer; here the immediate timing is pinned so the next message is what dispatches.
    process.env.OC_BOX_IDLE_PRE_EXPIRY_MS = "off";
    const key = "idle-no-summary";
    api.idle.writeIdleCandidate(dir, { v: 1, sessionKey: key, sessionId: who.sessionId, turnKey: sourceTurn });
    const before = Date.now();
    // the idle turn is dispatched and ends without a summary; inside the grace window the session waits
    if ((await submit(key)) !== "IDLE_RECOVERY_PENDING") fail("IDLE_ADMITTED_INSIDE_GRACE");
    const recorded = api.idle.readIdleOp(dir, key, revision);
    const currentSubmits = () => counters.submits;
    const currentShutdowns = () => counters.shutdowns;
    if (currentSubmits() !== 1) fail(`IDLE_TURN_DISPATCHES_${currentSubmits()}`);
    if (currentShutdowns() !== 1 || !((recorded?.runnerKilledAt ?? 0) >= before)) fail("IDLE_NO_SHUTDOWN_EVIDENCE");
    if (recorded?.disposition !== undefined || !api.idle.readPendingIdle(dir, key)) fail("IDLE_SETTLED_INSIDE_GRACE");
    // after the grace window egress still has no row for the idle turn: the op settles and stops blocking submit
    api.idle.writeIdleOp(dir, { ...recorded!, runnerKilledAt: Date.now() - api.idle.IDLE_STOPPED_GRACE_MS - 1 });
    if ((await submit(key)) !== "admitted") fail("IDLE_SESSION_STILL_BLOCKED");
    const settled = api.idle.readIdleOp(dir, key, revision);
    if (
      settled?.abandonReason !== "idle_turn_never_sent" ||
      api.idle.readPendingIdle(dir, key) !== undefined ||
      api.idle.readIdleCandidate(dir, key) !== undefined
    ) {
      fail(`IDLE_SESSION_STILL_BLOCKED_${String(settled?.abandonReason)}`);
    }
    if (currentSubmits() !== 1) fail("IDLE_TURN_REDISPATCHED");
    // a shutdown that fails is no evidence: nothing is recorded and nothing settles on the clock alone
    api.idle.writeIdleCandidate(dir, { v: 1, sessionKey: "idle-stuck", sessionId: who.sessionId, turnKey: sourceTurn });
    const stuck = await submit("idle-stuck", async () => {
      throw new Error("busy");
    });
    if (
      stuck !== "IDLE_RECOVERY_PENDING" ||
      api.idle.readIdleOp(dir, "idle-stuck", revision)?.runnerKilledAt !== undefined ||
      !api.idle.readPendingIdle(dir, "idle-stuck")
    ) {
      fail("IDLE_SETTLED_WITHOUT_EVIDENCE");
    }
    // an op stranded by older code in a container that no longer exists: written before this
    // runtime started, so that start is its shutdown evidence and the next submit settles it.
    // The start is pinned past the grace: the real one is PID 1's, and on a CI runner booted less than
    // IDLE_STOPPED_GRACE_MS ago the grace was unmet, red by runner uptime (OCV5-583; OCV5-458 for the unit test).
    api.idle.setRuntimeIncarnationStartForTest(Date.now() - api.idle.IDLE_STOPPED_GRACE_MS - 1_000);
    const stranded = "idle-stranded";
    const idleTurn = createHash("sha256").update(`${stranded}:${revision}`).digest("hex");
    api.idle.startIdleOp({
      dir,
      sessionKey: stranded,
      sourceSessionId: who.sessionId,
      sourceTurnKey: sourceTurn,
      revision,
      idleTurnKey: idleTurn,
      frozenTail: [],
      attachments: [],
    });
    api.idle.writeIdleNative(dir, {
      v: 1,
      opId: idleTurn,
      revision,
      sessionId: who.sessionId,
      modelCalls: 0,
      modelStarted: true,
      frozenTail: [],
      attachments: [],
    });
    const long = new Date(Date.UTC(2001, 0, 1));
    utimesSync(join(dir, "idle-ops", encodeURIComponent(stranded), `${revision}.json`), long, long);
    const submits = counters.submits;
    if ((await submit(stranded)) !== "admitted") fail("IDLE_STRANDED_OP_BLOCKS");
    const released = api.idle.readIdleOp(dir, stranded, revision);
    if (
      released?.disposition !== "abandoned" ||
      released.abandonReason !== "idle_turn_never_sent" ||
      api.idle.readPendingIdle(dir, stranded) !== undefined ||
      counters.submits !== submits
    ) {
      fail(`IDLE_STRANDED_OP_${String(released?.disposition)}`);
    }
    // the incident's own shape: after the slot switch egress knows neither the source nor the idle turn
    const lost = "idle-lost-source";
    const lostSource = "2".repeat(64);
    const lostTurn = createHash("sha256").update(`${lost}:${revision}`).digest("hex");
    api.idle.startIdleOp({
      dir,
      sessionKey: lost,
      sourceSessionId: who.sessionId,
      sourceTurnKey: lostSource,
      revision,
      idleTurnKey: lostTurn,
      frozenTail: [],
      attachments: [],
    });
    api.idle.writeIdleNative(dir, {
      v: 1,
      opId: lostTurn,
      revision,
      sessionId: who.sessionId,
      modelCalls: 0,
      modelStarted: true,
      frozenTail: [],
      attachments: [],
    });
    utimesSync(join(dir, "idle-ops", encodeURIComponent(lost), `${revision}.json`), long, long);
    if ((await submit(lost)) !== "admitted") fail("IDLE_LOST_SOURCE_OP_BLOCKS");
    if (
      api.idle.readIdleOp(dir, lost, revision)?.abandonReason !== "idle_turn_never_sent" ||
      api.idle.readPendingIdle(dir, lost) !== undefined ||
      counters.submits !== submits
    ) {
      fail("IDLE_LOST_SOURCE_OP");
    }
    return "[ocv5-319-idle-no-summary] PASS — an idle turn that ends without a summary leaves evidence and the session is released";
  } finally {
    Reflect.deleteProperty(process.env, "OC_BOX_IDLE_PRE_EXPIRY_MS");
    api.idle.setRuntimeIncarnationStartForTest(undefined);
    await routes.close();
    rmSync(root, { recursive: true, force: true });
  }
}
