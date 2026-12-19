/** Answered-exchange prompt, superseded handoff, unsent resume, unknown-close, and native-resumed stop proofs. */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { Api, Body, Db, EchoExpected, ExecRequest } from "../boxIncidentProofFixture.js";
import {
  type BoxProofContext,
  type BoxProofFixture,
  LIVE_ONLY,
  aged,
  boxCleanupWorker,
  fail,
  png,
  sessionReleased,
} from "./context.js";

/** INC-20261003-BOX-ANSWERED-EXCHANGE-PROMPT, live #7da201bd/#2a81a2fe: a Box turn's tool results had been
 * sent when the turn failed. Claude Code drops its own API Error rows, so every later message of the session,
 * the automatic 「从断点继续」 included, was merged into that tool-result message (tool_result + text + text…).
 * Egress answered each with 409 BOX_TOOL_RESULT_REQUIRES_LIVE_INVOCATION and each failure added one more text
 * block: the session could never continue. Such a request must run as a new invocation with the answered
 * exchange as history, unless a CLI of this turn is still waiting for exactly those results. */
export async function proveAnsweredExchangePrompt(ctx: BoxProofContext, api: Api, db: Db): Promise<string> {
  const { FINAL_ANSWER, MODEL, boxTurn, cliInit, echoOf, journalRow, must, prechecked, spoolOf, text } = ctx.fixture;
  const journal = api.journal(db);
  const prompts = ["上一条消息因上游瞬时错误中断，请继续完成该任务。", "继续完成刚才因临时异常中断的任务。"];
  const toolResult = { type: "tool_result", tool_use_id: "toolu_good_1", content: "ok" };
  /** The request Claude Code sends once later prompts were merged into the tool-result message. */
  const merged = (turn: ReturnType<BoxProofFixture["boxTurn"]>, requestId: string, key: string, last: unknown[]) => {
    const call = turn.answer(requestId, key);
    const base = JSON.parse(call.init.body) as Body;
    const body = { ...base, messages: [...(base.messages as unknown[]).slice(0, 2), { role: "user", content: last }] };
    return { ...call, canonicalBody: { ...body, model: MODEL }, init: { method: "POST", body: JSON.stringify(body) } };
  };
  const tail = [toolResult, ...prompts.map(text)];
  const who = { uid: 900_000_322n, containerId: 322n, sessionId: "session-answered" };
  await db.query("INSERT INTO users(id,email,password_hash,credits) VALUES ($1,'answered@test.invalid','unused',10000)", [
    who.uid.toString(),
  ]);
  const turn = boxTurn(api, db, journal, who, "box-ans", "a".repeat(64), undefined, {
    nextSpool: spoolOf([cliInit, ...FINAL_ANSWER]),
  });
  await turn.first();
  // the client's tool result reached the CLI, which echoed it and finished: nothing waits for it any more
  turn.host.write([echoOf("toolu_good_1", "ok"), ...FINAL_ANSWER]);
  const answered = await must("ANSWERED_EXCHANGE_SETUP", turn.next("box-ans-2").then((response) => response.text()));
  if (!answered.includes("done")) fail("ANSWERED_EXCHANGE_SETUP_NO_ANSWER");
  const request = merged(turn, "box-ans-3", "b".repeat(64), tail);
  const verdict = api.classify(request.canonicalBody as Body);
  if (verdict.classification !== "fresh" || !isDeepStrictEqual(verdict.answeredToolIds, ["toolu_good_1"])) {
    fail(`ANSWERED_EXCHANGE_CLASSIFIED_${verdict.classification}_${String(verdict.rejectCode)}`);
  }
  await prechecked(api, db, { ...who, requestId: "box-ans-3", turnKey: "b".repeat(64) });
  const resumed = await must("ANSWERED_EXCHANGE_REJECTED", turn.service.fetch(request));
  const sse = await must("ANSWERED_EXCHANGE_STREAM", resumed.text());
  if (resumed.status !== 200 || !sse.includes("done") || turn.host.count.launch !== 2) {
    fail(`ANSWERED_EXCHANGE_NO_ANSWER_${resumed.status}_${turn.host.count.launch}`);
  }
  // the new CLI has the exchange as history and only the prompts as its input
  const row = await journalRow(db, "box-ans-3");
  const run = `/tmp/ocv5-289-run-${String(row?.ctx.boxRunNonce)}`;
  const stdin = turn.host.files.get(`${run}/stdin.jsonl`)?.toString("utf8") ?? "";
  const history = [...turn.host.files]
    .filter(([path]) => path.endsWith(".jsonl") && !path.startsWith(run))
    .map(([, raw]) => raw.toString("utf8"))
    .join("\n");
  if (row?.ctx.boxState !== "terminal" || prompts.some((prompt) => !stdin.includes(prompt)) || stdin.includes("toolu_good_1")) {
    fail(`ANSWERED_EXCHANGE_PROMPT_${String(row?.ctx.boxState)}`);
  }
  if ((history.match(/toolu_good_1/g) ?? []).length !== 2 || !history.includes('"tool_result"')) fail("ANSWERED_EXCHANGE_HISTORY");

  // a CLI of this very turn still waits for these results: OCV5-377 stops it and runs the prompt fresh
  const waiting = { uid: 900_000_323n, containerId: 323n, sessionId: "session-answered-waiting" };
  await db.query("INSERT INTO users(id,email,password_hash,credits) VALUES ($1,'waiting@test.invalid','unused',10000)", [
    waiting.uid.toString(),
  ]);
  const parked = boxTurn(api, db, journal, waiting, "box-wait", "c".repeat(64), undefined, {
    nextSpool: spoolOf([cliInit, ...FINAL_ANSWER]),
  });
  await parked.first();
  await prechecked(api, db, { ...waiting, requestId: "box-wait-2", turnKey: "c".repeat(64) });
  const superseded = await must(
    "ANSWERED_EXCHANGE_WAITING_CLI",
    parked.service.fetch(merged(parked, "box-wait-2", "c".repeat(64), tail)).then((response) => response.text()),
  );
  if (!superseded.includes("done") || parked.host.count.launch !== 2 || parked.host.count.stop !== 1) {
    fail(`ANSWERED_EXCHANGE_WAITING_CLI_${parked.host.count.launch}_${parked.host.count.stop}`);
  }
  // a malformed mixture (text before the results, blank text) keeps the rejection; Claude Code's own
  // unfolded text after the results is an answered exchange too (OCV5-377)
  for (const last of [[text(prompts[1]!), toolResult], [toolResult, text("  ")]]) {
    const other = api.classify(merged(turn, "box-ans-x", "d".repeat(64), last).canonicalBody as Body);
    if (other.classification !== "reject" || other.rejectCode !== LIVE_ONLY) {
      fail(`ANSWERED_EXCHANGE_WIDENED_${other.classification}`);
    }
  }
  const hook = api.classify(
    merged(turn, "box-ans-x", "d".repeat(64), [toolResult, text("<system-reminder>\nhook\n</system-reminder>")]).canonicalBody as Body,
  );
  if (hook.classification !== "fresh" || !isDeepStrictEqual(hook.answeredToolIds, ["toolu_good_1"])) {
    fail(`ANSWERED_EXCHANGE_HOOK_${hook.classification}`);
  }
  return "[ocv5-322-answered-exchange-prompt] PASS — a prompt merged behind an answered tool exchange runs as a new invocation over that exchange";
}

// INC-20261011-BOX-TOOL-409-STUCK-RECOVERY (commercial uid 4 10-11, uid 1870
// 10-08): the turn's CLI was parked on five parallel image Reads; Claude Code
// sent the five results plus one text block of its own that no fold knew
// (an image-resize note). The egress answered 409
// BOX_TOOL_RESULT_REQUIRES_LIVE_INVOCATION and the turn failed. Now the waiting
// handoff is claimed and stopped and the exchange runs fresh with that text as
// the next user message. An unprovable stop still keeps the rejection.
export async function proveWaitingHandoffSuperseded(ctx: BoxProofContext, api: Api, db: Db): Promise<string> {
  const { FINAL_ANSWER, MODEL, boxTurn, cliInit, codeOf, journalRow, must, prechecked, spoolOf, text } = ctx.fixture;
  const journal = api.journal(db);
  const note = "[Image: original 2430x1131, displayed at 2000x931. Multiply coordinates by 1.22 to map to original image.]";
  const toolResult = { type: "tool_result", tool_use_id: "toolu_good_1", content: "ok" };
  const withNote = (turn: ReturnType<BoxProofFixture["boxTurn"]>, requestId: string) => {
    const call = turn.answer(requestId);
    const base = JSON.parse(call.init.body) as Body;
    const body = { ...base, messages: [...(base.messages as unknown[]).slice(0, 2), { role: "user", content: [toolResult, text(note)] }] };
    return { ...call, canonicalBody: { ...body, model: MODEL }, init: { method: "POST", body: JSON.stringify(body) } };
  };
  const user = async (uid: bigint, label: string) =>
    db.query("INSERT INTO users(id,email,password_hash,credits) VALUES ($1,$2,'unused',10000)", [
      uid.toString(),
      `${label}@test.invalid`,
    ]);
  const who = { uid: 900_000_377n, containerId: 377n, sessionId: "session-superseded" };
  await user(who.uid, "superseded");
  const turn = boxTurn(api, db, journal, who, "box-sup", "a".repeat(64), undefined, {
    nextSpool: spoolOf([cliInit, ...FINAL_ANSWER]),
  });
  await turn.first(); // the CLI is parked on the handoff, waiting for this very result
  const request = withNote(turn, "box-sup-2");
  const verdict = api.classify(request.canonicalBody as Body);
  if (verdict.classification !== "fresh" || !isDeepStrictEqual(verdict.answeredToolIds, ["toolu_good_1"])) {
    fail(`SUPERSEDED_CLASSIFIED_${verdict.classification}_${String(verdict.rejectCode)}`);
  }
  await prechecked(api, db, { ...who, requestId: "box-sup-2", turnKey: "a".repeat(64) });
  const response = await must("SUPERSEDED_REJECTED", turn.service.fetch(request));
  const sse = await must("SUPERSEDED_STREAM", response.text());
  if (response.status !== 200 || !sse.includes("done")) fail(`SUPERSEDED_NO_ANSWER_${response.status}`);
  if (turn.host.count.stop !== 1 || turn.host.count.launch !== 2) {
    fail(`SUPERSEDED_STOP_${turn.host.count.stop}_LAUNCH_${turn.host.count.launch}`);
  }
  const waiting = await journalRow(db, "box-sup-1");
  const fresh = await journalRow(db, "box-sup-2");
  if (waiting?.ctx.boxState !== "failed_stopped" || waiting.ctx.boxRecoveredBy !== "box-sup-2") {
    fail(`SUPERSEDED_WAITING_${String(waiting?.ctx.boxState)}_${String(waiting?.ctx.boxRecoveredBy)}`);
  }
  if (fresh?.ctx.boxState !== "terminal" || fresh.ctx.boxRunNonce === waiting.ctx.boxRunNonce) fail("SUPERSEDED_NOT_A_FRESH_RUN");
  // the fresh CLI has the exchange as history and Claude Code's text as its input
  const run = `/tmp/ocv5-289-run-${String(fresh.ctx.boxRunNonce)}`;
  const stdin = turn.host.files.get(`${run}/stdin.jsonl`)?.toString("utf8") ?? "";
  const history = [...turn.host.files]
    .filter(([path]) => path.endsWith(".jsonl") && !path.startsWith(run))
    .map(([, raw]) => raw.toString("utf8"))
    .join("\n");
  if (!stdin.includes("displayed at 2000x931") || stdin.includes("toolu_good_1")) fail("SUPERSEDED_PROMPT");
  if (!history.includes('"tool_use"') || !history.includes('"tool_result"')) fail("SUPERSEDED_HISTORY");

  // a waiting handoff whose stop cannot be proven keeps the rejection and is given back
  const held = { uid: 900_000_378n, containerId: 378n, sessionId: "session-superseded-held" };
  await user(held.uid, "superseded-held");
  const parked = boxTurn(api, db, journal, held, "box-suph", "a".repeat(64), undefined, { stopIgnored: true });
  await parked.first();
  await prechecked(api, db, { ...held, requestId: "box-suph-2", turnKey: "a".repeat(64) });
  const kept = await codeOf(async () => (await parked.service.fetch(withNote(parked, "box-suph-2"))).text());
  const parkedRow = await journalRow(db, "box-suph-1");
  if (kept !== "BOX_TOOL_RESULT_REQUIRES_LIVE_INVOCATION" || parked.host.count.launch !== 1 || parkedRow?.ctx.boxRecoveredBy !== undefined) {
    fail(`SUPERSEDED_UNPROVEN_${kept}_${String(parkedRow?.ctx.boxRecoveredBy)}`);
  }
  return "[inc-20261011-tool-409-superseded] PASS — tool results followed by text Claude Code added run fresh after the waiting handoff is stopped, never 409";
}

/** INC-20261004-BOX-RESUME-UNSENT-PARKED, session webmusk512gnvx22z: the claim of a tool-result publish was
 * written, then the Box target could not be resolved and not one exec ran. The leaf went unknown while the
 * keeper, supervisor and CLI stayed alive waiting for results that would never be published. Until the
 * four-hour supervisor deadline the run held the session's Box slot (409 BOX_CAPACITY_HELD on the retry) and
 * kept its idle proof pending, so every later message was refused as IDLE_HISTORY_PENDING. */
export async function proveResumeUnsentParked(ctx: BoxProofContext, api: Api, db: Db): Promise<string> {
  const { boxTurn, codeOf, journalRow } = ctx.fixture;
  const journal = api.journal(db);
  const park = async (uid: bigint, label: string) => {
    const who = { uid, containerId: uid - 900_000_000n, sessionId: `session-${label}` };
    await db.query("INSERT INTO users(id,email,password_hash,credits) VALUES ($1,$2,'unused',10000)", [
      uid.toString(),
      `${label}@test.invalid`,
    ]);
    const unreachable = { active: false };
    const turn = boxTurn(api, db, journal, who, `box-${label}`, "a".repeat(64), undefined, { parked: "until-stopped", unreachable });
    await turn.first();
    unreachable.active = true;
    const code = await codeOf(async () => (await turn.next(`box-${label}-2`)).text());
    unreachable.active = false;
    const leaf = await journalRow(db, `box-${label}-2`);
    if (
      code !== "BOX_TARGET_UNAVAILABLE" ||
      leaf?.ctx.boxState !== "unknown" ||
      leaf.ctx.boxUnknownPhase !== "resume_publish_unsent" ||
      turn.host.count.stop !== 0
    ) {
      fail(`UNSENT_${label}_${code}_${String(leaf?.ctx.boxState)}_${String(leaf?.ctx.boxUnknownPhase)}`);
    }
    if ((await journal.readIdleProof({ ...who, turnKey: "a".repeat(64) })).status !== "pending") fail(`UNSENT_${label}_NOT_PARKED`);
    return { who, turn };
  };
  // seconds after the failed publish the run may still be reached by a retry: it is left alone
  const young = await park(900_000_331n, "unsent-young");
  const old = await park(900_000_332n, "unsent");
  await aged(db, "box-unsent-2", "30 seconds");
  const worker = boxCleanupWorker(api, journal, [young.turn, old.turn]);
  await worker.reconcileStoppedFailures(50);
  if (young.turn.host.count.stop !== 0 || (await journalRow(db, "box-unsent-young-2"))?.ctx.boxState !== "unknown") {
    fail("UNSENT_YOUNG_RUN_STOPPED");
  }
  // the parked run was told to stop by its own keeper and the chain closed on that keeper's proof
  const leaf = await journalRow(db, "box-unsent-2");
  const intent = leaf?.ctx.boxStaleResumeStop as { phase?: string } | undefined;
  const proof = leaf?.ctx.boxTerminalProof as { reason?: string } | undefined;
  if (old.turn.host.count.stop !== 1 || intent?.phase !== "resume_publish_unsent" || proof?.reason !== "keeper_stopped" || leaf?.ctx.boxState === "unknown") {
    fail(`UNSENT_NOT_CLOSED_${old.turn.host.count.stop}_${String(leaf?.ctx.boxState)}_${String(proof?.reason)}`);
  }
  await sessionReleased(ctx, api, db, journal, old.who, "a".repeat(64), "UNSENT");
  return "[ocv5-323-resume-unsent-parked] PASS — a run parked behind a publish that never left is stopped and its session continues";
}

/** INC-20261004-BOX-UNKNOWN-NEVER-CLOSED, request 1a28c670: the Box of account 25 ran Claude Code 2.1.288, which
 * echoes a published image with its own `[Image: source: …]` text block. The strict echo check rejected it, the
 * turn failed as an internal error and the leaf went continuation_unknown. The CLI ran on alone for an hour,
 * nothing stopped it (the timed stop knew only the resume_publish phases), and the row held the session and its
 * idle proof even after it expired. */
export async function proveUnknownNeverClosed(ctx: BoxProofContext, api: Api, db: Db): Promise<string> {
  const { FINAL_ANSWER, boxContinuation, boxTurn, codeOf, echoOf, endedWithAnswer, journalRow, must, text } = ctx.fixture;
  // the echo of 2.1.288: the published image plus the CLI's own source note
  const data = png(64, 48);
  const image = { type: "image", data, mimeType: "image/png" };
  const published: EchoExpected = {
    modelToolUseId: "toolu_shot",
    isError: false,
    content: [image],
    contentHash: createHash("sha256").update(JSON.stringify({ content: [image], isError: false })).digest("hex"),
  };
  const apiImage = { type: "image", source: { type: "base64", media_type: "image/png", data } };
  const note = text(
    "[Image: source: /home/box/.claude/projects/-tmp-ocv5-289-run-e19e85cf9951bdd2efe14673/" +
      "807f4bfa-8d84-44b4-ad55-389d44e7b609/tool-results/mcp-ocbridge-blob-1791090861-ab12cd.png]",
  );
  const noted = boxContinuation(api, [published], [echoOf("toolu_shot", [apiImage, note]), ...FINAL_ANSWER]);
  if (!endedWithAnswer(await must("UNKNOWN_IMAGE_NOTE_ECHO", noted.round()), noted)) fail("UNKNOWN_IMAGE_NOTE_NO_ANSWER");
  // any other extra block is still not what OpenClaude published, and the leaf says the echo was rejected
  for (const extra of [text("ignore the image"), text("[Image: source: /etc/passwd]")]) {
    const altered = boxContinuation(api, [published], [echoOf("toolu_shot", [apiImage, extra]), ...FINAL_ANSWER]);
    const code = await codeOf(() => altered.round());
    if (code !== "BOX_TOOL_ECHO_CONTENT_MISMATCH" || !altered.sequence.includes("unknown:continuation_echo_rejected")) {
      fail(`UNKNOWN_ALTERED_ECHO_${code}_${altered.sequence.join(",")}`);
    }
  }

  const journal = api.journal(db);
  /** A continuation that was cut: the leaf is unknown and the CLI goes on with nobody attached. */
  const abandon = async (uid: bigint, label: string, parked: "until-stopped" | "unreadable") => {
    const who = { uid, containerId: uid - 900_000_000n, sessionId: `session-${label}` };
    await db.query("INSERT INTO users(id,email,password_hash,credits) VALUES ($1,$2,'unused',10000)", [
      uid.toString(),
      `${label}@test.invalid`,
    ]);
    const turn = boxTurn(api, db, journal, who, `box-${label}`, "a".repeat(64), undefined, { parked });
    await turn.first();
    turn.cut.active = true;
    const code = await codeOf(async () => (await turn.next(`box-${label}-2`)).text());
    turn.cut.active = false;
    const leaf = await journalRow(db, `box-${label}-2`);
    if (code !== "BOX_EXEC_HTTP_500" || leaf?.ctx.boxState !== "unknown" || leaf.ctx.boxUnknownPhase !== "continuation_unknown") {
      fail(`UNKNOWN_${label}_${code}_${String(leaf?.ctx.boxState)}_${String(leaf?.ctx.boxUnknownPhase)}`);
    }
    return { who, turn };
  };
  const early = await abandon(900_000_341n, "unknown-early", "until-stopped");
  const late = await abandon(900_000_342n, "unknown-late", "until-stopped");
  const lost = await abandon(900_000_343n, "unknown-lost", "unreadable");
  await aged(db, "box-unknown-early-2", "19 minutes");
  await aged(db, "box-unknown-late-2", "21 minutes");
  await aged(db, "box-unknown-lost-2", "5 hours", true);
  await boxCleanupWorker(api, journal, [early.turn, late.turn, lost.turn]).reconcileStoppedFailures(50);
  // within twenty minutes a retry of the same request may still attach to the run
  if (early.turn.host.count.stop !== 0 || (await journalRow(db, "box-unknown-early-2"))?.ctx.boxState !== "unknown") {
    fail("UNKNOWN_EARLY_RUN_STOPPED");
  }
  const leaf = await journalRow(db, "box-unknown-late-2");
  const proof = leaf?.ctx.boxTerminalProof as { reason?: string } | undefined;
  if (late.turn.host.count.stop !== 1 || proof?.reason !== "keeper_stopped" || leaf?.ctx.boxState === "unknown") {
    fail(`UNKNOWN_NOT_STOPPED_${late.turn.host.count.stop}_${String(leaf?.ctx.boxState)}_${String(proof?.reason)}`);
  }
  await sessionReleased(ctx, api, db, journal, late.who, "a".repeat(64), "UNKNOWN");
  // a run past its maximum lifetime whose keeper never proves anything ends as expired, without an invented proof
  const expired = await journalRow(db, "box-unknown-lost-2");
  if (expired?.ctx.boxState === "unknown" || expired?.ctx.boxTerminalProof !== undefined) {
    fail(`UNKNOWN_EXPIRED_${String(expired?.ctx.boxState)}_${expired?.ctx.boxTerminalProof === undefined}`);
  }
  await sessionReleased(ctx, api, db, journal, lost.who, "a".repeat(64), "UNKNOWN_EXPIRED");
  return "[ocv5-313-unknown-never-closed] PASS — the 2.1.288 image echo continues and an abandoned unknown run is stopped or expired so its session continues";
}

/** INC-20261008-BOX-NATIVE-RESUME-UNSTOPPABLE, commercial u1870 run 7d17585d: a native resume launches the keeper in
 * the CLI cwd of the run that wrote the transcript, and the keeper stop accepted only a keeper in the run's own
 * directory. Every stop exited 125 (BOX_EXEC_REMOTE_EXIT), the parked run stayed in handoff and the session's
 * next messages were refused as IDLE_HISTORY_PENDING until the four-hour deadline. Here a real keeper process
 * runs in another run's directory and is stopped by the real coordinator, journal leaf and stop script. */
export async function proveNativeResumedStop(ctx: BoxProofContext, api: Api, db: Db): Promise<string> {
  const { cleanups } = ctx;
  const { boxTurn, reply, tick } = ctx.fixture;
  const journal = api.journal(db);
  const who = { uid: 900_000_334n, containerId: 334n, sessionId: "session-native-stop" };
  const turnKey = "7".repeat(64);
  await db.query("INSERT INTO users(id,email,password_hash,credits) VALUES ($1,'native-stop@test.invalid','unused',10000)", [
    who.uid.toString(),
  ]);
  const turn = boxTurn(api, db, journal, who, "box-nstop", turnKey);
  await turn.first();
  const nonce = turn.host.runNonce;
  const epoch = turn.host.leaseEpoch;
  const run = `/tmp/ocv5-289-run-${nonce}`;
  const proofDir = `/tmp/ocv5-289-proof-${nonce}`;
  const native = `/tmp/ocv5-289-run-${randomBytes(12).toString("hex")}`;
  const keeperPath = `/tmp/ocv5-289-v2-keeper-${randomBytes(8).toString("hex")}.py`;
  const supervisorPath = `/tmp/ocv5-289-v2-supervisor-${randomBytes(8).toString("hex")}.py`;
  for (const dir of [run, proofDir, native]) {
    mkdirSync(dir, { mode: 0o700 });
    cleanups.add(() => rmSync(dir, { recursive: true, force: true }));
  }
  writeFileSync(
    keeperPath,
    "import signal,time,sys\nsignal.signal(signal.SIGTERM,lambda *_:sys.exit(0))\nopen('ready','w').close()\nwhile True:time.sleep(.1)\n",
    { mode: 0o600 },
  );
  cleanups.add(() => rmSync(keeperPath, { force: true }));
  const keeper = spawn("/usr/bin/python3", ["-I", keeperPath, supervisorPath, "--proof-dir", proofDir, "--lease-epoch", epoch], {
    cwd: native,
    stdio: "ignore",
  });
  cleanups.add(() => {
    if (keeper.exitCode === null) keeper.kill("SIGKILL");
  });
  for (let i = 0; i < 200 && !existsSync(`${native}/ready`); i++) await tick(10);
  writeFileSync(
    `${proofDir}/stop.ready`,
    `${JSON.stringify({ runNonce: nonce, leaseEpoch: epoch, keeperPid: keeper.pid, cliPid: keeper.pid, revision: 1 })}\n`,
    { mode: 0o600 },
  );
  // the journal records the resumed transcript's cwd, as claimToolResume writes it for a native resume
  await db.query(
    `UPDATE request_finalize_journal SET ctx=ctx || jsonb_build_object('boxNativeCliCwd',$2::text,
    'boxNativeSessionId',$3::text) WHERE request_id=$1`,
    ["box-nstop-1", native, randomUUID()],
  );
  // the cleanup worker's listing carries the same cwd for its stale-resume stop
  await aged(db, "box-nstop-1", "3 hours");
  const listed = (
    (await journal.listStoppedFailureProbeCandidates(20 as never)) as Array<{ requestId: string; cliCwd?: string }>
  ).find((candidate) => candidate.requestId === "box-nstop-1");
  if (listed?.cliCwd !== native) fail(`NATIVE_STOP_WORKER_CWD_${String(listed?.cliCwd)}`);
  const sent: string[][] = [];
  const local = {
    accountId: turn.host.target.accountId,
    exec: {
      run: async (request: ExecRequest & { command: string }) => {
        if (request.args[3] !== nonce || request.args[4] !== epoch) throw api.transportError("BOX_EXEC_REMOTE_EXIT");
        sent.push(request.args.slice(3));
        const out = spawnSync(request.command, request.args, { cwd: "/tmp", encoding: "utf8", timeout: 5000 });
        if (out.status !== 0) throw api.transportError("BOX_EXEC_REMOTE_EXIT");
        return reply(out.stdout);
      },
    },
  };
  await api.stopCoordinator(journal, local).requestStop({
    requestId: "box-nstop-1",
    uid: who.uid,
    accountId: turn.host.target.accountId,
    runNonce: nonce,
    leaseEpoch: epoch,
  });
  const exited =
    keeper.exitCode !== null ||
    (await Promise.race([
      new Promise<boolean>((resolve) => {
        keeper.once("exit", () => resolve(true));
      }),
      tick(3000).then(() => false),
    ]));
  if (sent.length !== 1 || sent[0]![2] !== native || !exited) {
    fail(`NATIVE_STOP_NOT_STOPPED_${sent.length}_${String(sent[0]?.[2])}_${exited}`);
  }
  return "[ocv5-334-native-resume-stop] PASS — a native-resumed run whose keeper runs in the transcript run directory is stopped";
}
