/** Parked Box turn release proofs: process-absent liveness, idle-proof stop, container rebuild, and pre-Box refusals. */
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { misrecordedRun, rereadError } from "../boxCliRepairProof.js";
import type { Api, Db } from "../boxIncidentProofFixture.js";
import {
  type BoxProofContext,
  aged,
  boxCleanupWorker,
  egressInternalRoutes,
  fail,
  gatewaySession,
  lookedEarlier,
  rearm,
  sessionReleased,
  submitMessage,
} from "./context.js";

/** INC-20261017-BOX-HELD-NO-PROCESS, commercial account 79 (10-17 07:10-08:28Z): three handoff leaves of uid 4
 * held the account after their CLIs were gone from the Box. No terminal proof could be read
 * (BOX_EXEC_REMOTE_EXIT), the leaves were neither stale resumes nor 4 h 15 min old, so every probe logged
 * box_stop_probe_pending until an operator closed them by hand. The cleanup worker now looks at the Box:
 * nothing of the run on two looks a minute apart, or across a reboot, closes it as an expired run is closed,
 * money untouched. A leaf whose completed calls are not settled yet is not closed, and the alert's own
 * query reports it. */
export async function proveProcessAbsentReleased(ctx: BoxProofContext, api: Api, db: Db): Promise<string> {
  const { PROOF_BOOT, boxTurn, journalRow, money } = ctx.fixture;
  const journal = api.journal(db);
  const turnKey = "e".repeat(64);
  const park = async (uid: bigint, label: string) => {
    const who = { uid, containerId: uid - 900_000_000n, sessionId: `session-${label}` };
    await db.query("INSERT INTO users(id,email,password_hash,credits) VALUES ($1,$2,'unused',10000)", [
      uid.toString(),
      `${label}@test.invalid`,
    ]);
    const look = { state: "alive", boot: PROOF_BOOT };
    const turn = boxTurn(api, db, journal, who, `box-${label}`, turnKey, undefined, { parked: "unreadable", liveness: look });
    await turn.first();
    const requestId = `box-${label}-1`;
    if ((await journalRow(db, requestId))?.ctx.boxState !== "handoff") fail(`ABSENT_${label}_FIXTURE`);
    // past the launch grace and the live finalizer's grace; nowhere near the 4 h 15 min ceiling
    await aged(db, requestId, "10 minutes", true);
    return { who, turn, look, requestId };
  };
  const gone = await park(900_000_488n, "gone");
  const rebooted = await park(900_000_489n, "rebooted");
  // the product's own billing recovery settles the calls these rounds completed (10-17: 1943 credits)
  const billed = new Map<string, Awaited<ReturnType<typeof journalRow>>>();
  for (const run of [gone, rebooted]) {
    const outcome = await api.settleBoxBilling(db, run.requestId, run.who.uid);
    if (outcome !== "settled") fail(`ABSENT_${run.requestId}_SETTLE_${outcome}`);
    const row = await journalRow(db, run.requestId);
    if (row?.state !== "committed" || row.ctx.boxState !== "handoff") {
      fail(`ABSENT_${run.requestId}_NOT_SETTLED_${String(row?.state)}`);
    }
    billed.set(run.requestId, row);
  }
  // this one's completed calls are not settled yet: closing it would hide them from the billing scan
  const unsettled = await park(900_000_490n, "unsettled");
  if ((await journalRow(db, unsettled.requestId))?.state !== "inflight") fail("ABSENT_UNSETTLED_FIXTURE");
  const runs = [gone, rebooted, unsettled];
  const moneyBefore = await Promise.all([gone, rebooted].map((run) => money(db, run.who.uid)));
  const worker = boxCleanupWorker(
    api,
    journal,
    runs.map((run) => run.turn),
    api.holds(db),
  );
  const round = async () => {
    for (const run of runs) await rearm(db, run.requestId);
    await worker.reconcileStoppedFailures(50);
  };
  const state = async (requestId: string) => (await journalRow(db, requestId))?.ctx;
  // the CLIs are alive and waiting: nothing is recorded or closed
  await round();
  for (const run of runs) {
    const ctxRow = await state(run.requestId);
    if (ctxRow?.boxState !== "handoff" || ctxRow.boxRunAbsent !== undefined || run.turn.host.count.look !== 1) {
      fail(`ABSENT_ALIVE_${run.requestId}_${String(ctxRow?.boxState)}_${run.turn.host.count.look}`);
    }
  }
  // the CLIs are gone: a first look only records
  for (const run of runs) run.look.state = "absent";
  await round();
  for (const run of runs) {
    const ctxRow = await state(run.requestId);
    if (ctxRow?.boxState !== "handoff" || ctxRow.boxRunAbsent === undefined) fail(`ABSENT_FIRST_LOOK_${run.requestId}`);
  }
  // within the minute the same boot confirms nothing; a reboot of the Box confirms at once
  rebooted.look.boot = "6c1e2f3a-4b5c-4d6e-8f70-000000000488";
  await round();
  if ((await state(gone.requestId))?.boxState !== "handoff") fail("ABSENT_CLOSED_WITHIN_A_MINUTE");
  // a minute later the same boot confirms too
  await lookedEarlier(db, gone.requestId, 61_000);
  await lookedEarlier(db, unsettled.requestId, 61_000);
  await round();
  for (const run of [gone, rebooted]) {
    const row = await journalRow(db, run.requestId);
    const close = row?.ctx.boxExpiredClose as { cause?: string; priorBoxState?: string } | undefined;
    const before = billed.get(run.requestId);
    if (
      row?.ctx.boxState !== "expired_unproven" ||
      close?.cause !== "box_process_absent" ||
      close.priorBoxState !== "handoff" ||
      row.state !== before?.state ||
      row.credits !== before?.credits ||
      run.turn.host.count.stop !== 0
    ) {
      fail(`ABSENT_NOT_RELEASED_${run.requestId}_${String(row?.ctx.boxState)}_${String(close?.cause)}_${row?.state}_${row?.credits}`);
    }
  }
  // closing changed no money: same usage, ledger and wallets as right after settlement
  const moneyAfter = await Promise.all([gone, rebooted].map((run) => money(db, run.who.uid)));
  if (!isDeepStrictEqual(moneyBefore, moneyAfter)) fail(`ABSENT_MONEY_${JSON.stringify([moneyBefore, moneyAfter])}`);
  for (const run of [gone, rebooted]) {
    await sessionReleased(ctx, api, db, journal, run.who, turnKey, `ABSENT_${run.requestId.toUpperCase().replaceAll("-", "_")}`);
  }
  // unsettled: still held, and ten minutes on the alert's own query names it
  if ((await state(unsettled.requestId))?.boxState !== "handoff") fail("ABSENT_UNSETTLED_CLOSED");
  await lookedEarlier(db, unsettled.requestId, 10 * 60_000);
  const stuck = api.boxHoldStuck.rows((await db.query(api.boxHoldStuck.sql)).rows);
  const named = stuck.find((row) => row.requestId === unsettled.requestId);
  if (!named?.absent || stuck.some((row) => row.requestId === gone.requestId || row.requestId === rebooted.requestId)) {
    fail(`ABSENT_ALERT_${stuck.map((row) => row.requestId).join(",")}`);
  }
  return "[ocv5-488-process-absent-released] PASS — a parked run whose processes are gone from the Box is released on two looks without its age or any money change, and an unsettled one is held and alerted";
}

/** INC-20261017-BOX-HELD-NO-PROCESS, the session side: the turn had ended in uid 4's container while its Box
 * CLI stayed parked on the handoff, and each next message read that turn's idle proof as pending and was
 * refused. A container reads a turn's idle proof only once that turn ended on its side, so egress stops the
 * parked leaf on that read the way a browser Stop does, whatever ended the turn (here nothing the adapter
 * knows: no /internal/box/stop is ever sent). */
export async function proveIdleProofStopsParkedTurn(ctx: BoxProofContext, api: Api, db: Db): Promise<string> {
  const { boxTurn, journalRow, tick } = ctx.fixture;
  if (!api.egressSource.includes("stopParked: { journal: new BoxHoldRelease(getPool()), coordinator: boxStopCoordinator }")) {
    fail("IDLE_STOP_NOT_WIRED_IN_EGRESS");
  }
  const journal = api.journal(db);
  const who = { uid: 900_000_491n, containerId: 491n, sessionId: "session-idle-stop" };
  const turnKey = "4910".repeat(16);
  await db.query("INSERT INTO users(id,email,password_hash,credits) VALUES ($1,'idle-stop@test.invalid','unused',10000)", [
    who.uid.toString(),
  ]);
  const turn = boxTurn(api, db, journal, who, "box-idlestop", turnKey);
  await turn.first();
  const routes = await egressInternalRoutes(ctx, api, journal, who, turn.host.target, undefined, api.holds(db));
  const dir = api.home;
  const counters = { submits: 0, shutdowns: 0 };
  const session = gatewaySession(api, "idle-stop-session", counters);
  api.idle.writeIdleCandidate(dir, { v: 1, sessionKey: session.sessionKey, sessionId: who.sessionId, turnKey });
  try {
    // the first message reads the pending proof; egress starts the stop on that read
    const first = await submitMessage(api, session);
    let leaf = await journalRow(db, "box-idlestop-1");
    for (let i = 0; i < 400 && leaf?.ctx.boxState !== "failed_stopped"; i++) {
      await tick(25);
      leaf = await journalRow(db, "box-idlestop-1");
    }
    await routes.settled();
    if (routes.calls.includes("/internal/box/stop") || turn.host.count.stop !== 1 || leaf?.ctx.boxState !== "failed_stopped") {
      fail(`IDLE_STOP_${first}_${turn.host.count.stop}_${String(leaf?.ctx.boxState)}_${routes.calls.join(",")}`);
    }
    const idle = await api.fetchIdleProof({ sessionId: who.sessionId, turnKey });
    if (idle.status !== "failed") fail(`IDLE_STOP_IDLE_${idle.status}`);
    if ((await submitMessage(api, session)) !== "admitted") fail("IDLE_STOP_NEXT_MESSAGE_STILL_BLOCKED");
  } finally {
    await routes.close();
  }
  return "[ocv5-488-idle-proof-stops-parked-turn] PASS — a turn the container has ended stops its parked Box leaf on the next idle read and the next message passes";
}

/** INC-20261017-BOX-HELD-NO-PROCESS, the container side (commercial uid 4, 10-17): the deploy at 07:53 rebuilt
 * oc-v5-u4 while its turns' Box CLIs were parked on tool handoffs. Nothing could answer them any more, nothing
 * stopped them, and the user's next messages from the new container waited out the held session.
 * OCV5-488 deviation (user-approved 10-17): the plan's gateway keepalive lease is replaced by a server-side
 * check. A user has at most one active container; a handoff leaf whose turn ran in any other one is
 * abandoned. A keepalive would only cover containers already running a new runtime, and a rebuilt container
 * is exactly the one that never sends it. A leaf in the active container is never stopped by this, however
 * long its tools run. */
export async function proveContainerRebuiltStopsParkedTurn(ctx: BoxProofContext, api: Api, db: Db): Promise<string> {
  const { FINAL_ANSWER, boxHost, boxTurn, cliInit, codeOf, journalRow, must, prechecked, spoolOf } = ctx.fixture;
  const journal = api.journal(db);
  const who = { uid: 900_000_492n, containerId: 492n, sessionId: "session-rebuilt" };
  const turnKey = "4920".repeat(16);
  await db.query("INSERT INTO users(id,email,password_hash,credits) VALUES ($1,'rebuilt@test.invalid','unused',10000)", [
    who.uid.toString(),
  ]);
  const turn = boxTurn(api, db, journal, who, "box-rebuilt", turnKey, undefined, { parked: "until-stopped" });
  await turn.first();
  const leafId = "box-rebuilt-1";
  // the tools have been running for ten minutes: long, but legitimate while the container lives
  await aged(db, leafId, "10 minutes");
  const worker = boxCleanupWorker(api, journal, [turn], api.holds(db));
  await rearm(db, leafId);
  await worker.reconcileStoppedFailures(50);
  if (turn.host.count.stop !== 0 || (await journalRow(db, leafId))?.ctx.boxState !== "handoff") {
    fail(`REBUILT_LIVE_CONTAINER_STOPPED_${turn.host.count.stop}`);
  }
  // the deploy rebuilds the container: the old one vanishes, a new one is the user's active container
  const rebuilt = { ...who, containerId: 493n };
  await db.query("UPDATE agent_containers SET state='vanished' WHERE id=$1", [who.containerId.toString()]);
  await db.query("INSERT INTO agent_containers(id,user_id,state) VALUES ($1,$2,'active')", [
    rebuilt.containerId.toString(),
    who.uid.toString(),
  ]);
  const nextFrom = async (requestId: string) => {
    await prechecked(api, db, { ...rebuilt, requestId, turnKey: "d".repeat(64) });
    return boxHost(api, spoolOf([cliInit, ...FINAL_ANSWER]), {
      capacityWaitMs: 500,
      real: { journal, ...rebuilt, accountId: who.containerId, requestId, turnKey: "d".repeat(64) },
    });
  };
  // as on 10-17: the new container's next message finds the session still held by the parked run
  const blocked = await codeOf(async () => (await nextFrom("rebuilt-before")).round());
  if (blocked !== "BOX_CAPACITY_HELD") fail(`REBUILT_NOT_HELD_${blocked}`);
  await rearm(db, leafId);
  await worker.reconcileStoppedFailures(50);
  const leaf = await journalRow(db, leafId);
  const stopCount = Number(turn.host.count.stop);
  if (stopCount !== 1 || leaf?.ctx.boxState !== "failed_stopped" || leaf.ctx.boxAbandonedHandoffStop === undefined) {
    fail(`REBUILT_NOT_STOPPED_${stopCount}_${String(leaf?.ctx.boxState)}`);
  }
  const idle = await journal.readIdleProof({ ...who, turnKey });
  if (idle.status !== "failed") fail(`REBUILT_IDLE_${idle.status}`);
  const next = await nextFrom("rebuilt-after");
  if ((await must("REBUILT_NEXT_MESSAGE", next.round())).kind !== "final" || !next.sse().includes("done")) {
    fail("REBUILT_NEXT_MESSAGE_NO_ANSWER");
  }
  return "[ocv5-488-container-rebuilt-stops-parked-turn] PASS — a handoff whose container was rebuilt is stopped and the new container's next message runs, while one in the active container is left alone";
}

/** INC-20261017-BOX-HELD-NO-PROCESS, the turn side. OCV5-315 and OCV5-486 each added one exact reject to the
 * adapter's stop (409 BOX_* "continuation rejected", then the authority gate's config_changed), and the next
 * unlisted refusal would pin a session again. OCV5-488 deviation (user-approved 10-17): any refusal egress
 * answers before the request reaches Box stops the parked turn (a 4xx in egress' error shape, except 408, 429
 * and BOX_REPLAY_PENDING). A 5xx or timeout does not: the run may still finish, and the cleanup worker's
 * success recovery then delivers its answer, which a stop would throw away. */
export async function proveAnyRefusalStopsParkedTurn(ctx: BoxProofContext, api: Api, db: Db): Promise<string[]> {
  const { BOX_BASH, CLI_MODEL, CLI_TOOLS, MODEL, boxTurn, call, cliInit, journalRow, say, start, stop } = ctx.fixture;
  const journal = api.journal(db);
  const endTurn = async (uid: bigint, label: string, status: number, code: string, message: string, stopExpected: boolean) => {
    const who = { uid, containerId: uid - 900_000_000n, sessionId: `session-${label}` };
    const turnKey = createHash("sha256").update(label).digest("hex");
    await db.query("INSERT INTO users(id,email,password_hash,credits) VALUES ($1,$2,'unused',10000)", [
      uid.toString(),
      `${label}@test.invalid`,
    ]);
    const turn = boxTurn(api, db, journal, who, `box-${label}`, turnKey);
    await turn.first();
    // egress' own answer, serialized the way /v1/messages sends it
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
      status,
      code,
      message,
      "4880000000000000000000000000000a",
    );
    const routes = await egressInternalRoutes(ctx, api, journal, who, turn.host.target);
    try {
      const runner = Object.assign(new EventEmitter(), {
        model: MODEL,
        sessionId: who.sessionId,
        setConsultTurn: () => {},
        submit: async () => {},
        interrupt: () => true,
      });
      const ccbTurn = api.ccbAdapter(runner).submitTurn({
        input: "continue",
        turnKey,
        onEvent: () => {},
        sessionTotals: { totalCostUSD: 0, turns: 0 },
        toolUseIdToName: new Map(),
      });
      await ccbTurn.submitted;
      runner.emit("message", { type: "result", subtype: "success", is_error: true, result: `API Error: ${status} ${wire}` });
      if ((await ccbTurn.summary)?.isError !== true) fail(`REFUSAL_${label}_TURN_NOT_ENDED`);
      await routes.settled(stopExpected ? "/internal/box/stop" : undefined);
      return {
        calls: routes.calls.filter((path) => path === "/internal/box/stop").length,
        stops: turn.host.count.stop,
        state: String((await journalRow(db, `box-${label}-1`))?.ctx.boxState),
      };
    } finally {
      await routes.close();
    }
  };
  // not one of the codes the exact list knew
  const refused = await endTurn(900_000_494n, "refused-400", 400, "BOX_REQUEST_UNSUPPORTED", "request shape not supported", true);
  if (refused.calls !== 1 || refused.stops !== 1 || refused.state !== "failed_stopped") {
    fail(`REFUSAL_NOT_STOPPED_${refused.calls}_${refused.stops}_${refused.state}`);
  }
  const transient = await endTurn(
    900_000_495n,
    "transient-503",
    503,
    "BOX_REPLAY_UNAVAILABLE",
    "previous Box response unavailable",
    false,
  );
  if (transient.calls !== 0 || transient.stops !== 0 || transient.state !== "handoff") {
    fail(`REFUSAL_5XX_STOPPED_${transient.calls}_${transient.stops}_${transient.state}`);
  }
  // OCV5-509: a re-read run the protocol refuses ends the turn like a refusal, so the parked run is stopped and
  // the automatic recovery can run the turn on, instead of the same 503 on every retry. The re-read: the CLI's
  // record of the call is not the streamed one, which no number of reads changes; a transport failure is not one.
  const reread = rereadError(
    api.decoder(CLI_MODEL, CLI_TOOLS),
    misrecordedRun({ call, cliInit, start, say, stop, BOX_BASH, CLI_MODEL }),
  );
  if (!api.replayRejection(reread) || api.replayRejection(api.transportError("BOX_EXEC_TIMEOUT"))) {
    fail("REPLAY_REJECTION_NOT_CLASSIFIED");
  }
  const replayRejected = await endTurn(
    900_000_509n,
    "replay-rejected-409",
    409,
    "BOX_REPLAY_REJECTED",
    "previous Box response was rejected",
    true,
  );
  if (replayRejected.calls !== 1 || replayRejected.stops !== 1 || replayRejected.state !== "failed_stopped") {
    fail(`REPLAY_REJECTED_NOT_STOPPED_${replayRejected.calls}_${replayRejected.stops}_${replayRejected.state}`);
  }
  return [
    "[ocv5-488-any-refusal-stops-parked-turn] PASS — a refusal before Box of any code stops the parked Box turn, and a 5xx leaves the run to finish and deliver its answer",
    "[ocv5-509-replay-rejection-ends-turn] PASS — a re-read Box run the protocol refuses ends the turn as a refusal and stops the parked run, not a retried 503",
  ];
}
