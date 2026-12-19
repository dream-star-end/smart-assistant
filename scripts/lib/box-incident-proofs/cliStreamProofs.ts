/** Non-DB Box CLI stream decoding, mixed-call handoff, capacity wait, and spool-read retry proofs. */
import { isDeepStrictEqual } from "node:util";
import type { Api, Decoder, ExecRequest } from "../boxIncidentProofFixture.js";
import { type BoxProofContext, echoCode, fail } from "./context.js";

// The CLI stream of a Box tool round, as the detached runner spools it.

// INC-20261001-BOX-CLI-REJECTED-CALL-TURN-FAIL: the model called a tool name
// this Box invocation does not expose (bare Bash). Claude Code answered with
// its own <tool_use_error> and the model retried in a new message of the same
// run; the decoder rejected the first call with BOX_TOOL_ID_OR_NAME_INVALID
// and the turn failed. The client must see one continuing message and receive
// only the retried call, billed for both model calls.
// The same incident: a message sent right after the previous turn of the
// session, which was still settling, was refused with BOX_CAPACITY_HELD
// ("消息未开始处理"). Admission waits up to 45s for the slot; a caller that left
// never gets a late admission, and one that commits anyway is prestart-closed.
export async function proveCliRejectedCall(ctx: BoxProofContext, api: Api): Promise<string> {
  const {
    CLI_MODEL,
    BOX_BASH,
    CLI_TOOLS,
    cliInit,
    REJECTED_CALL,
    BRIDGE_CALL,
    cliError,
    text,
    start,
    call,
    stop,
    boxHost,
    spoolOf,
    boxContinuation,
    publishedText,
    echoOf,
    codeOf,
    tick,
    boxTextHost,
  } = ctx.fixture;
  const model = CLI_MODEL;
  const boxName = BOX_BASH;
  const tools = CLI_TOOLS;
  const init = cliInit;
  const rejected = REJECTED_CALL;
  const retry = BRIDGE_CALL;
  const feed = (records: unknown[]) => {
    const decoder = api.decoder(model, tools);
    let sse = "";
    let last: ReturnType<Decoder["push"]> | null = null;
    for (const record of records) {
      last = decoder.push(`${JSON.stringify(record)}\n`);
      sse += last.sse;
      if (last.candidate || last.finalCandidate) break;
    }
    return { decoder, sse, last };
  };
  const failsWith = (records: unknown[]): string => {
    try {
      feed(records);
    } catch (error) {
      return String((error as { code?: unknown }).code ?? "THREW");
    }
    return "ACCEPTED";
  };
  let run: ReturnType<typeof feed>;
  try {
    run = feed([init, ...rejected, cliError("toolu_bad_1"), ...retry]);
  } catch (error) {
    fail(`REJECTED_CALL_TURN_FAILED_${String((error as { code?: unknown }).code ?? "THREW")}`);
  }
  const candidate = run.last?.candidate;
  if (!candidate) fail("REJECTED_CALL_NO_HANDOFF");
  if ((run.sse.match(/event: message_start/g) ?? []).length !== 1) fail("REJECTED_CALL_SECOND_MESSAGE");
  if (run.sse.includes("toolu_bad_1")) fail("REJECTED_CALL_VISIBLE");
  if (!run.sse.includes("Let me run it.") || !run.sse.includes("Using the bridge.")) fail("REJECTED_CALL_TEXT_LOST");
  if (!isDeepStrictEqual(candidate.toolUses.map((use) => [use.id, use.clientName]), [["toolu_good_1", "Bash"]])) {
    fail("REJECTED_CALL_WRONG_HANDOFF");
  }
  if (!isDeepStrictEqual([candidate.inputTokens, candidate.outputTokens, candidate.cacheReadTokens], [40, 16, 5])) {
    fail("REJECTED_CALL_USAGE");
  }
  if (
    !isDeepStrictEqual(run.decoder.completedMessage().content, [
      text("Let me run it."),
      text("Using the bridge."),
      { type: "tool_use", id: "toolu_good_1", name: "Bash", input: { value: "x" } },
    ])
  ) {
    fail("REJECTED_CALL_CONTENT");
  }
  const held = run.decoder.commitHandoff({
    durableRevision: "rev-1",
    journaledToolUseIds: ["toolu_good_1"],
    verifiedPendingToolUseIds: ["toolu_good_1"],
  });
  if (!held.includes('"name":"Bash"') || (held.match(/event: message_stop/g) ?? []).length !== 1) fail("REJECTED_CALL_HELD");
  // only Claude Code's own unknown-tool answer for that call is merged
  if (failsWith([init, ...rejected, ...retry]) !== "BOX_TOOL_CLI_ERROR_MISSING") fail("REJECTED_CALL_NO_CLI_ERROR");
  if (failsWith([init, ...rejected, cliError("toolu_bad_1", "ran fine")]) !== "BOX_TOOL_CLI_ERROR_INVALID") {
    fail("REJECTED_CALL_FREE_TEXT");
  }
  if (failsWith([init, ...rejected, cliError("toolu_other")]) !== "BOX_TOOL_CLI_ERROR_INVALID") fail("REJECTED_CALL_OTHER_ID");
  // A message that also calls an exposed tool is no longer refused (OCV5-328, see
  // proveMixedCallTurnCut): the exposed call is handed off and the unexposed one
  // still never reaches the client.
  const mixed = feed([
    init,
    start("msg_a"),
    ...call("msg_a", 0, "toolu_good", boxName),
    ...call("msg_a", 1, "toolu_bad_1", "Bash", [{ type: "tool_use", id: "toolu_good", name: boxName, input: { value: "x" } }]),
    ...stop("tool_use", 7),
  ]);
  if (
    !isDeepStrictEqual(mixed.last?.candidate?.toolUses.map((use) => [use.id, use.clientName]), [["toolu_good", "Bash"]]) ||
    mixed.sse.includes("toolu_bad_1")
  ) {
    fail("REJECTED_CALL_MIXED_MESSAGE");
  }
  const mixedHeld = mixed.decoder.commitHandoff({
    durableRevision: "rev-1",
    journaledToolUseIds: ["toolu_good"],
    verifiedPendingToolUseIds: ["toolu_good"],
  });
  if (mixedHeld.includes("toolu_bad_1")) fail("REJECTED_CALL_MIXED_MESSAGE_VISIBLE");
  // the whole first round: launched once, the retry is handed off, nothing is left unknown
  const whole = boxHost(api, spoolOf([init, ...rejected, cliError("toolu_bad_1"), ...retry]));
  const handoff = await whole
    .round()
    .catch((error: unknown) => fail(`REJECTED_CALL_ROUND_FAILED_${String((error as { code?: unknown }).code ?? (error as Error).message)}`));
  if (handoff.kind !== "tool_handoff" || whole.count.launch !== 1) fail("REJECTED_CALL_ROUND_NO_HANDOFF");
  if (
    (whole.sse().match(/event: message_start/g) ?? []).length !== 1 ||
    whole.sse().includes("toolu_bad_1") ||
    !whole.sse().includes('"name":"Bash"') ||
    !whole.sse().trimEnd().endsWith("}") ||
    (whole.sse().match(/event: message_stop/g) ?? []).length !== 1
  ) {
    fail("REJECTED_CALL_ROUND_SSE");
  }
  if (whole.sequence.some((step) => step.startsWith("unknown") || step === "retain-unknown")) {
    fail("REJECTED_CALL_ROUND_LEFT_UNKNOWN");
  }

  // the same collision in a later round of the turn
  const laterRound = boxContinuation(
    api,
    [publishedText("toolu_prior", "ok")],
    [echoOf("toolu_prior", "ok"), ...rejected, cliError("toolu_bad_1"), ...retry],
  );
  const laterHandoff = await laterRound
    .round()
    .catch((error: unknown) => fail(`REJECTED_CALL_CONTINUATION_FAILED_${String((error as { code?: unknown }).code)}`));
  if (
    laterHandoff.kind !== "tool_handoff" ||
    !isDeepStrictEqual(laterRound.sequence, ["handoff"]) ||
    (laterRound.sse().match(/event: message_start/g) ?? []).length !== 1 ||
    laterRound.sse().includes("toolu_bad_1")
  ) {
    fail("REJECTED_CALL_CONTINUATION");
  }

  // the next message while the previous turn still holds the slot
  const slotHeld = () => new Error("BOX_CAPACITY_HELD");
  const settling = boxHost(api, spoolOf([init, ...retry]), {
    admit: (n) => {
      if (n < 3) throw slotHeld();
    },
  });
  const started = await settling
    .round()
    .catch((error: unknown) => fail(`CAPACITY_NOT_WAITED_${String((error as Error).message)}`));
  if (started.kind !== "tool_handoff" || settling.count.admit !== 3 || settling.count.launch !== 1) {
    fail("CAPACITY_WAIT_DID_NOT_START_TURN");
  }
  // bounded: a slot that stays held ends in the original rejection, nothing staged or launched
  const stuck = boxHost(api, spoolOf([init, ...retry]), {
    admit: () => {
      throw slotHeld();
    },
    capacityWaitMs: 900,
  });
  if ((await codeOf(stuck.round)) !== "BOX_CAPACITY_HELD") fail("CAPACITY_WAIT_REJECTION_CHANGED");
  if (stuck.count.admit < 2 || stuck.count.launch !== 0 || stuck.sequence.includes("stage") || !stuck.disposed) {
    fail("CAPACITY_WAIT_UNBOUNDED_OR_STAGED");
  }
  // the production window is 45s, with backoff, and returns the first rejection unchanged
  if (api.capacityWaitMs !== 45_000) fail("CAPACITY_WINDOW_NOT_45S");
  let clock = 0;
  let attempts = 0;
  const first = slotHeld();
  const lasted = await api
    .waitCapacity(
      () => {
        attempts++;
        throw attempts === 1 ? first : slotHeld();
      },
      new AbortController().signal,
      {
        now: () => clock,
        sleep: async (ms: number) => {
          clock += ms;
        },
      },
    )
    .catch((error: unknown) => error);
  if (!(lasted instanceof Error) || lasted.message !== "BOX_CAPACITY_HELD") fail("CAPACITY_WINDOW_RESULT");
  if (clock > 45_000 || clock < 40_000 || attempts < 20) fail(`CAPACITY_WINDOW_${clock}_${attempts}`);
  let other = 0;
  const otherErr = await api
    .waitCapacity(
      () => {
        other++;
        throw new Error("BOX_JOURNAL_BASIS_INVALID");
      },
      new AbortController().signal,
      { now: () => 0, sleep: async () => {} },
    )
    .catch((error: unknown) => error);
  if (other !== 1 || !(otherErr instanceof Error)) fail("CAPACITY_WAIT_RETRIED_OTHER_FAILURE");
  // the caller leaves during the wait: no further admission attempt, no launch
  const leaving = new AbortController();
  const left = boxHost(api, spoolOf([init, ...retry]), {
    admit: () => {
      throw slotHeld();
    },
    signal: leaving.signal,
  });
  const gone = codeOf(left.round);
  await tick(100);
  const attemptsAtAbort = left.count.admit;
  leaving.abort();
  if ((await gone) !== "BOX_TOOL_ABORTED" && (await gone) !== "BOX_CAPACITY_HELD") fail(`CAPACITY_ABORT_${await gone}`);
  await tick(700);
  if (left.count.admit !== attemptsAtAbort || left.count.launch !== 0) fail("CAPACITY_ADMITTED_AFTER_ABORT");
  // an admission still in flight when the caller left commits late: prestart-closed, never launched
  const lateAbort = new AbortController();
  let commit: () => void = () => {};
  const late = boxHost(api, spoolOf([init, ...retry]), {
    signal: lateAbort.signal,
    admit: () =>
      new Promise<void>((resolve) => {
        commit = resolve;
      }),
  });
  const lateRound = codeOf(late.round);
  await tick(20);
  lateAbort.abort();
  if ((await lateRound) !== "BOX_TOOL_ABORTED") fail("CAPACITY_LATE_NOT_ABORTED");
  commit();
  await tick(20);
  if (!late.sequence.includes("prestart-stopped") || late.count.launch !== 0) fail("CAPACITY_LATE_ADMISSION_HELD");

  // the text lane: the session's previous turn frees its lease while the new message waits
  const waited = boxTextHost(api, 5_000);
  const previous = waited.registry.open({ uid: 3n, sessionId: "session-proof", accountId: 20n });
  setTimeout(() => waited.registry.confirmRemoteStopped(previous), 300);
  const response = await waited
    .fetch()
    .catch((error: unknown) => fail(`CAPACITY_TEXT_NOT_WAITED_${String((error as { code?: unknown }).code)}`));
  if (response.status !== 200 || !(await response.text()).includes("answer")) fail("CAPACITY_TEXT_NO_ANSWER");
  const busy = boxTextHost(api, 0);
  const holder = busy.registry.open({ uid: 3n, sessionId: "session-proof", accountId: 20n });
  if ((await codeOf(() => busy.fetch())) !== "BOX_CAPACITY_HELD" || busy.calls.length !== 0) fail("CAPACITY_TEXT_NO_WAIT_CHANGED");
  busy.registry.confirmRemoteStopped(holder);
  const textAbort = new AbortController();
  const lateText = boxTextHost(api, 5_000);
  let commitText: () => void = () => {};
  lateText.journal.admit = () =>
    new Promise<void>((resolve) => {
      commitText = () => {
        lateText.calls.push("admit");
        resolve();
      };
    });
  const lateFetch = codeOf(() => lateText.fetch(textAbort.signal));
  await tick(50);
  textAbort.abort();
  await lateFetch;
  commitText();
  await tick(50);
  if (!isDeepStrictEqual(lateText.calls, ["admit", "prestart-stopped"])) fail(`CAPACITY_TEXT_LATE_${lateText.calls.join(",")}`);
  return "[ocv5-301-cli-rejected-call] PASS — a call the CLI rejects is retried inside one visible turn";
}

// INC-20261006-BOX-MIXED-CALL-TURN-CUT (OCV5-328, #27da48a8): one model message
// called an exposed tool and, beside it, tools this Box run does not expose.
// Claude Code runs the exposed call and answers the others itself with
// "No such tool available". The decoder refused the whole message, so the turn
// ended early. Now the exposed call is handed off, the others are recorded as
// hidden, and the next round takes the CLI's own answers to them before the
// model goes on. Both rounds run through the product's own entry points.
export async function proveMixedCallTurnCut(ctx: BoxProofContext, api: Api): Promise<string> {
  const {
    BOX_BASH,
    FINAL_ANSWER,
    boxContinuation,
    boxHost,
    call,
    cliError,
    cliInit,
    codeOf,
    echoOf,
    endedWithAnswer,
    must,
    publishedText,
    say,
    spoolOf,
    start,
    stop,
  } = ctx.fixture;
  const hidden = "mcp__openclaude-memory__delegate_task";
  const noSuchTool = (id: string, name = hidden) =>
    cliError(id, `<tool_use_error>Error: No such tool available: ${name}</tool_use_error>`);
  const message = [
    start("msg_a"),
    ...say("msg_a", 0, "Checking both."),
    ...call("msg_a", 1, "toolu_good_1", BOX_BASH),
    ...call("msg_a", 2, "toolu_hidden_1", hidden),
    ...call("msg_a", 3, "toolu_hidden_2", hidden),
    ...stop("tool_use", 9),
  ];
  const first = boxHost(api, spoolOf([cliInit, ...message]));
  const handoff = await must("MIXED_CALL_ROUND_FAILED", first.round());
  if (handoff.kind !== "tool_handoff" || first.count.launch !== 1) fail("MIXED_CALL_NO_HANDOFF");
  if (first.sse().includes("toolu_hidden") || first.sse().includes(hidden)) fail("MIXED_CALL_HIDDEN_VISIBLE");
  if (
    (first.sse().match(/event: content_block_start/g) ?? []).length !== 2 ||
    !first.sse().includes('"name":"Bash"') ||
    !first.sse().includes("Checking both.")
  ) {
    fail("MIXED_CALL_WRONG_HANDOFF");
  }
  if (first.sequence.some((step) => step.startsWith("unknown") || step === "retain-unknown")) {
    fail("MIXED_CALL_ROUND_LEFT_UNKNOWN");
  }
  const recorded = first.handoffs.at(-1) as { rejectedToolUses?: unknown } | undefined;
  const rejected = [
    { id: "toolu_hidden_1", name: hidden },
    { id: "toolu_hidden_2", name: hidden },
  ];
  if (!isDeepStrictEqual(recorded?.rejectedToolUses, rejected)) fail("MIXED_CALL_HIDDEN_NOT_RECORDED");
  // Round 2: the CLI's answers to the hidden calls arrive around the echo of the published result.
  const results = [publishedText("toolu_good_1", "ok")];
  const echo = echoOf("toolu_good_1", "ok");
  const [one, two] = [noSuchTool("toolu_hidden_1"), noSuchTool("toolu_hidden_2")];
  for (const records of [[echo, one, two], [one, two, echo], [one, echo, two]]) {
    const next = boxContinuation(api, results, [...records, ...FINAL_ANSWER], {}, undefined, { rejectedToolUses: rejected });
    const ended = await must("MIXED_CALL_NEXT_FAILED", next.round());
    if (!endedWithAnswer(ended, next) || next.sse().includes("No such tool")) fail("MIXED_CALL_NEXT_CUT");
  }
  // Fail closed: the model cannot go on before every hidden call has its answer,
  // and answers no recorded hidden call is waiting for are still unbound echoes.
  const missing = boxContinuation(api, results, [echo, one, ...FINAL_ANSWER], {}, undefined, { rejectedToolUses: rejected });
  if ((await codeOf(() => missing.round())) !== "BOX_TOOL_CLI_ERROR_MISSING") fail("MIXED_CALL_MISSING_ANSWER_ACCEPTED");
  const unbound = boxContinuation(api, results, [echo, one, two, ...FINAL_ANSWER]);
  if ((await codeOf(() => unbound.round())) !== "BOX_TOOL_ECHO_ID_INVALID") fail("MIXED_CALL_UNBOUND_ANSWER_ACCEPTED");
  const altered = boxContinuation(
    api,
    results,
    [echo, noSuchTool("toolu_hidden_1", "Bash"), two, ...FINAL_ANSWER],
    {},
    undefined,
    { rejectedToolUses: rejected },
  );
  if ((await codeOf(() => altered.round())) !== "BOX_TOOL_CLI_ERROR_INVALID") fail("MIXED_CALL_ALTERED_ANSWER_ACCEPTED");
  return "[inc-20261006-mixed-call-turn-cut] PASS — a message that mixes an exposed call with hidden ones hands off the exposed call and the next round takes the CLI own answers to the hidden ones";
}

// INC-20261001-BOX-SPOOL-READ-TRANSIENT, live #2ee979cd: about 25 tool rounds
// into a long turn one exec request that reads the Box stdout spool was dropped
// at the network layer, and that single failed read ended the whole turn. The
// poller must read the same offset again and deliver the line; errors that say
// something about the account or the run itself are never retried.
export async function proveSpoolReadTransient(ctx: BoxProofContext, api: Api): Promise<string> {
  const {
    BRIDGE_CALL,
    FINAL_ANSWER,
    TEXT_ANSWER,
    TEXT_MODEL,
    boxContinuation,
    boxHost,
    cliInit,
    codeOf,
    echoOf,
    endedWithAnswer,
    must,
    publishedText,
    reply,
    spoolOf,
  } = ctx.fixture;
  const line = Buffer.from('{"type":"assistant"}\n', "utf8");
  const chunk = (bytes: Buffer, offset: number) => ({
    stdout: JSON.stringify({ data: bytes.toString("base64"), offset: offset + bytes.length }),
    stderrBytes: 0,
    exitCode: 0 as const,
  });
  const poll = (run: (offset: number, call: number) => unknown) => {
    const offsets: number[] = [];
    const exec = {
      run: async (request: { args: string[] }) => {
        const offset = Number(request.args[7]);
        offsets.push(offset);
        return run(offset, offsets.length);
      },
    };
    return {
      offsets,
      lines: api.pollSpool({
        exec,
        access: api.spoolAccess(),
        startOffset: 7,
        deadlineMs: 5000,
        pollIntervalMs: 1,
        retryDelaysMs: [1, 1],
      }),
    };
  };
  const dropped = poll((offset, call) => {
    if (call === 1) throw api.transportError("BOX_EXEC_TRANSPORT_UNKNOWN");
    if (call === 2) throw api.transportError("BOX_EXEC_HTTP_502");
    return chunk(call === 3 ? line : Buffer.alloc(0), offset);
  });
  let first: IteratorResult<{ text: string; endOffset: number }>;
  try {
    first = await dropped.lines.next();
  } catch (error) {
    fail(`SPOOL_DROPPED_READ_ENDED_TURN_${String((error as { code?: unknown }).code ?? "THREW")}`);
  }
  await dropped.lines.return(undefined);
  if (first.value?.text !== line.toString("utf8") || first.value.endOffset !== 7 + line.length) fail("SPOOL_LINE_LOST");
  if (!isDeepStrictEqual(dropped.offsets, [7, 7, 7])) fail("SPOOL_OFFSET_MOVED");
  const surfaces = async (code: string, expectCalls: number, label: string) => {
    const run = poll(() => {
      throw api.transportError(code);
    });
    const seen = await echoCode(async () => {
      await run.lines.next();
    });
    if (seen !== code) fail(`${label}_${seen}`);
    if (run.offsets.length !== expectCalls) fail(`${label}_CALLS_${run.offsets.length}`);
  };
  await surfaces("BOX_EXEC_ACCOUNT_GUARD_FAILED", 1, "SPOOL_ACCOUNT_GUARD_RETRIED");
  await surfaces("BOX_EXEC_TRANSPORT_UNKNOWN", 3, "SPOOL_RETRY_UNBOUNDED");
  // the incident path: a later round of a long turn polls the spool and one read is dropped
  const drop = (call: number) => {
    if (call === 1) throw api.transportError("BOX_EXEC_TRANSPORT_UNKNOWN");
  };
  const prior = publishedText("toolu_prior", "round 25");
  const closing = [echoOf("toolu_prior", "round 25"), ...FINAL_ANSWER];
  const cut = boxContinuation(api, [prior], closing, { spoolRead: drop });
  const ended = await cut
    .round()
    .catch((error: unknown) => fail(`SPOOL_CONTINUATION_ENDED_TURN_${String((error as { code?: unknown }).code)}`));
  if (!endedWithAnswer(ended, cut)) fail("SPOOL_CONTINUATION_NO_ANSWER");
  if (cut.offsets[0] !== 1234 || cut.offsets[1] !== 1234) fail("SPOOL_CONTINUATION_OFFSET_MOVED");
  // the terminal-proof read and the pending-call read of that round ride out the same drop
  const proofCut = boxContinuation(api, [prior], closing, { proofRead: drop });
  if (!endedWithAnswer(await must("SPOOL_PROOF_READ", proofCut.round()), proofCut) || proofCut.count.proofRead !== 2) {
    fail("SPOOL_PROOF_READ");
  }
  const pendingCut = boxContinuation(api, [prior], [echoOf("toolu_prior", "round 25"), ...BRIDGE_CALL], { pendingRead: drop });
  if (
    (await must("SPOOL_PENDING_READ", pendingCut.round())).kind !== "tool_handoff" ||
    pendingCut.count.pendingRead !== 2 ||
    !isDeepStrictEqual(pendingCut.sequence, ["handoff"])
  ) {
    fail("SPOOL_PENDING_READ");
  }
  // an error about the account itself still ends the round, unsettled
  const guarded = boxContinuation(api, [prior], closing, {
    spoolRead: () => {
      throw api.transportError("BOX_EXEC_ACCOUNT_GUARD_FAILED");
    },
  });
  if ((await codeOf(guarded.round)) !== "BOX_EXEC_ACCOUNT_GUARD_FAILED" || guarded.count.spoolRead !== 1 || guarded.sequence.includes("complete")) {
    fail("SPOOL_ACCOUNT_GUARD_CONTINUED");
  }
  // the first round of a turn reads through the same loops
  const firstHandoff = boxHost(api, spoolOf([cliInit, ...BRIDGE_CALL]), { spoolRead: drop, pendingRead: drop });
  if ((await must("SPOOL_FIRST_ROUND_HANDOFF", firstHandoff.round())).kind !== "tool_handoff" || firstHandoff.count.pendingRead !== 2) {
    fail("SPOOL_FIRST_ROUND_HANDOFF");
  }
  const firstFinal = boxHost(api, spoolOf([cliInit, ...FINAL_ANSWER]), { proofRead: drop });
  if (
    (await must("SPOOL_FIRST_ROUND_FINAL", firstFinal.round())).kind !== "final" ||
    firstFinal.count.proofRead !== 2 ||
    !firstFinal.sequence.includes("complete")
  ) {
    fail("SPOOL_FIRST_ROUND_FINAL");
  }
  // and so does a detached text round
  const textSpool = spoolOf(TEXT_ANSWER);
  let textProofReads = 0;
  const observed = await api
    .observeText({
      access: api.spoolAccess(),
      expectedModel: TEXT_MODEL,
      runNonce: "a".repeat(24),
      leaseEpoch: "b".repeat(32),
      deadlineMs: 30_000,
      target: {
        accountId: 20n,
        exec: {
          run: async (request: ExecRequest) => {
            if (request.args[5] === "--read") {
              const offset = Number(request.args[7]);
              return reply(
                JSON.stringify({ data: textSpool.subarray(offset).toString("base64"), offset: Math.max(offset, textSpool.length) }),
              );
            }
            drop(++textProofReads);
            return reply(
              `${JSON.stringify({
                runNonce: "a".repeat(24),
                leaseEpoch: "b".repeat(32),
                keeperPid: 101,
                cliPid: 102,
                reason: "worker_complete",
                revision: 1,
              })}\n`,
            );
          },
        },
      },
    })
    .catch((error: unknown) => fail(`SPOOL_TEXT_ROUND_${String((error as { code?: unknown }).code)}`));
  if (observed.proof.reason !== "worker_complete" || textProofReads !== 2) fail("SPOOL_TEXT_PROOF_READ");
  return "[ocv5-306-spool-read-transient] PASS — a dropped spool read is read again at the same offset";
}
