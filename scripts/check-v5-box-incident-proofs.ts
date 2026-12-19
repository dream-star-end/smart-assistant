/** Release gate for Box incidents whose only evidence was unit tests.
 * deploy-v5.sh runs this file from the pinned candidate archive:
 *   tsx scripts/check-v5-box-incident-proofs.ts --expect-sha <40-hex>
 * Each proof sends the request shape recorded for one incident through the
 * product's own admission and matching entry points and requires the outcome
 * the user needed: the turn continues. Shapes that must stay rejected are
 * checked next to it. A proof names its incident in the receipt.
 * --expect-sha is the builder archive SHA; the archive has no .git, so it is
 * recorded in the receipt and not compared here.
 * Incidents whose fix lives in the durable journal run against real Postgres:
 * TEST_DATABASE_URL must name a loopback *_test database (the same explicit
 * DSN the neighbouring success-recovery gate requires). The journal uses
 * session-local TEMP tables; the sessions backend needs several connections,
 * so it gets a randomly named schema that is dropped when the proof ends.
 * The Box account itself is simulated at its exec endpoint; everything
 * between the request and that endpoint is product code.
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { proveCliRepairedToolInput, proveForeignToolHistory } from "./lib/boxCliRepairProof.js";
import { proveGptWebCitationMarkers } from "./lib/boxGptWebCitationProof.js";
import { type Api, type Db, createBoxIncidentProofFixture } from "./lib/boxIncidentProofFixture.js";
import { proveLocalCatalogOwner } from "./lib/boxLocalCatalogOwnerProof.js";
import { provePendingUser } from "./lib/boxPendingUserProof.js";
import { proveReadPdfDocument } from "./lib/boxReadPdfProof.js";
import {
  proveUid4FirstFailurePreserved,
  proveUid4StoppedWorkerConverges,
  proveUpstreamRefusal,
} from "./lib/boxUid4FailureProof.js";
import {
  proveImageCaption,
  proveParallelImageCaption,
  proveParallelSkillBodies,
  proveResultRewriteEcho,
  proveSkillBudgetTail,
  proveSkillContinuation,
} from "./lib/box-incident-proofs/admissionAndImageProofs.js";
import {
  proveCliRejectedCall,
  proveMixedCallTurnCut,
  proveSpoolReadTransient,
} from "./lib/box-incident-proofs/cliStreamProofs.js";
import { type BoxProofContext, type CleanupRegistry, fail } from "./lib/box-incident-proofs/context.js";
import {
  proveConfigChangedBlocksNextMessage,
  proveIdleNoSummary,
  proveRejectBlocksNextMessage,
} from "./lib/box-incident-proofs/gatewayIdleProofs.js";
import {
  proveAnsweredExchangePrompt,
  proveNativeResumedStop,
  proveResumeUnsentParked,
  proveUnknownNeverClosed,
  proveWaitingHandoffSuperseded,
} from "./lib/box-incident-proofs/handoffExchangeProofs.js";
import {
  proveBoxCliFollowUpTurn,
  proveFreshProjectsDir,
  proveSandInstallNotResent,
  proveSandInstallerHostF1727e3,
  proveSandInstallerHostF95dbfb,
} from "./lib/box-incident-proofs/hostAndSandProofs.js";
import {
  proveOutputLimitResume,
  proveRecoveredToolExchange,
  proveRejectedStreamWedge,
  proveReplayPendingAfterCut,
  proveSyntheticTurnHeld,
} from "./lib/box-incident-proofs/journalStreamProofs.js";
import {
  proveAnyRefusalStopsParkedTurn,
  proveContainerRebuiltStopsParkedTurn,
  proveIdleProofStopsParkedTurn,
  proveProcessAbsentReleased,
} from "./lib/box-incident-proofs/parkedTurnStopProofs.js";
import {
  proveFinalizedTurnRecovery,
  proveRefusedRecoveryClosed,
  withSessionsBackend,
} from "./lib/box-incident-proofs/sessionsRecoveryProofs.js";
import { scaledMs } from "./lib/gateLoadScale.js";

const LIMIT_MS = 120_000;
const CANDIDATE = realpathSync(fileURLToPath(new URL("..", import.meta.url)));

export type Uid4BoxProofContext = {
  api: Api;
  db: Db;
  boxHost: typeof boxHost;
  prechecked: typeof prechecked;
  journalRow: typeof journalRow;
  money: typeof money;
  must: typeof must;
  codeOf: typeof codeOf;
  spoolOf: typeof spoolOf;
  cliInit: typeof cliInit;
  finalAnswer: typeof FINAL_ANSWER;
  model: string;
  upstreamModel: string;
  candidate: string;
};

function parseArgs(argv: string[]): string {
  const args = argv.slice(2);
  if (args.length !== 2 || args[0] !== "--expect-sha" || !/^[0-9a-f]{40}$/.test(args[1] ?? "")) {
    fail("usage: check-v5-box-incident-proofs.ts --expect-sha <40-hex>");
  }
  return args[1]!;
}

function expectReceipt(actual: string, expected: string): string {
  if (actual !== expected) fail(`RECEIPT_CHANGED: expected=${expected} actual=${actual}`);
  return actual;
}

function expectReceiptPrefix(actual: string, prefix: string): string {
  if (!actual.startsWith(prefix)) fail(`RECEIPT_PREFIX_CHANGED: expectedPrefix=${prefix} actual=${actual}`);
  return actual;
}

function expectReceipts(actual: string[], expected: readonly string[]): string[] {
  if (actual.length !== expected.length || actual.some((item, index) => item !== expected[index])) {
    fail(`RECEIPTS_CHANGED: expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`);
  }
  return actual;
}

/** Things this run created outside its own memory. */
const cleanups: CleanupRegistry = new Set<() => Promise<void> | void>();

/** Every cleanup is attempted; the first failure is reported after all of them ran. */
async function cleanUp(): Promise<void> {
  const pending = [...cleanups];
  cleanups.clear();
  const results = await Promise.allSettled(pending.reverse().map(async (undo) => undo()));
  const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failed) throw failed.reason;
}

const fixture = createBoxIncidentProofFixture(CANDIDATE, fail);
const {
  load,
  MODEL,
  CLI_MODEL,
  BOX_BASH,
  event,
  cliInit,
  start,
  stop,
  BRIDGE_CALL,
  spoolOf,
  tick,
  must,
  codeOf,
  boxHost,
  FINAL_ANSWER,
  testDatabase,
  withJournalDatabase,
  prechecked,
  journalRow,
  money,
  boxTurn,
} = fixture;

const ctx: BoxProofContext = { fixture, candidate: CANDIDATE, cleanups };

const proveCliRepaired = (api: Api) =>
  proveCliRepairedToolInput({
    boxHost: (spool, faults) => boxHost(api, spool, faults),
    spoolOf,
    cliInit,
    start,
    event,
    stop,
    BOX_BASH,
    CLI_MODEL,
    must,
    codeOf,
  });

/** INC-20261004-BOX-CLI-VERSION-UNREADABLE. Production v5-0ee3b3710: the version gate asked the exec transport
 * for a 64-byte response; the transport's floor is 1024, so the read was refused before it left and every Box
 * read as unreadable: no new Box turn could start. The read here goes through the real transport to a Box that
 * answers in the exec stream format. The gate of INC-20261004-BOX-UNKNOWN-NEVER-CLOSED is checked beside it:
 * any readable build is admitted on a new launch and annotated on a run that already exists. */
async function proveCliVersionRead(api: Api): Promise<string> {
  const frame = (flag: number, body: unknown): Buffer => {
    const payload = Buffer.from(JSON.stringify(body));
    const head = Buffer.alloc(5);
    head[0] = flag;
    head.writeUInt32BE(payload.length, 1);
    return Buffer.concat([head, payload]);
  };
  const boxRunning = (version: string, accountId = 25n) => {
    const state = { sent: 0, disposed: 0 };
    const exec = api.cliVersion.transport(async (_url, init) => {
      state.sent++;
      const request = JSON.parse(Buffer.from(init.body).subarray(5).toString("utf8")) as { command?: string };
      if (request.command !== "/usr/bin/python3") fail("CLI_VERSION_READ_REQUEST");
      return new Response(
        new Uint8Array(Buffer.concat([frame(0, { stdoutEvent: { data: `${version}\n` } }), frame(0, { exitEvent: {} }), frame(2, {})])),
      );
    });
    return {
      state,
      target: {
        accountId,
        exec,
        dispose: async () => {
          state.disposed++;
        },
      },
    };
  };
  const current = boxRunning("2.1.288");
  const version = await must("CLI_VERSION_READ", api.cliVersion.gate().read(current.target));
  if (version !== "2.1.288" || current.state.sent !== 1) fail(`CLI_VERSION_READ_${version}_${current.state.sent}`);
  // a new launch on that Box is admitted with its version; any readable build is admitted
  const resolve = api.cliVersion.launchResolver(async (args) => (args.box as ReturnType<typeof boxRunning>).target, api.cliVersion.gate());
  const admitted = await must("CLI_VERSION_LAUNCH", resolve({ box: boxRunning("2.1.288") }));
  if (admitted.cliVersion !== "2.1.288") fail("CLI_VERSION_LAUNCH_NOT_ANNOTATED");
  // (the gate trusts a readable result per account for a while, so the other Box is another account)
  const unlisted = boxRunning("2.1.999", 26n);
  const admittedUnlisted = await must("CLI_VERSION_UNLISTED", resolve({ box: unlisted }));
  if (admittedUnlisted.cliVersion !== "2.1.999" || unlisted.state.sent !== 1 || unlisted.state.disposed !== 0) {
    fail(`CLI_VERSION_UNLISTED_${admittedUnlisted.cliVersion}_${unlisted.state.disposed}`);
  }
  // a run that exists (continuation publish, stop, cleanup) is never refused by the gate
  const pinned = await must("CLI_VERSION_PINNED", resolve({ box: boxRunning("2.1.999", 27n), requiredAccountId: 27n }));
  if (pinned.cliVersion !== "2.1.999") fail("CLI_VERSION_PINNED_NOT_ANNOTATED");
  return "[ocv5-313-cli-version-read] PASS — the Box CLI version read leaves through the real exec transport and a supported Box is admitted";
}

// Note (INC-20261005-BOX-CC-LARGE-LINE): cursorBoxCcBridge stdio transport was removed in Phase 1 retirement.
async function main(): Promise<void> {
  const expectSha = parseArgs(process.argv);
  const deadline = setTimeout(() => {
    console.error("[box-incident-proofs] deadline exceeded");
    console.error("[gate-failure] [box-incident-proofs] deadline exceeded");
    // still drop what this run created, bounded, before failing
    void Promise.race([
      cleanUp().catch((failure: unknown) => {
        console.error("[box-incident-proofs] deadline cleanup failed:", failure instanceof Error ? failure.message : String(failure));
      }),
      tick(8_000),
    ]).then(() => process.exit(1));
  }, scaledMs(LIMIT_MS));
  const database = await testDatabase();
  // the gateway keeps its durable session state under OPENCLAUDE_HOME, read when its modules load
  const home = mkdtempSync(join(tmpdir(), "ocv5-308-home-"));
  cleanups.add(() => rmSync(home, { recursive: true, force: true }));
  process.env.OPENCLAUDE_HOME = home;
  const api = await load();
  const uid4Context = (db: Db): Uid4BoxProofContext => ({
    api,
    db,
    boxHost,
    prechecked,
    journalRow,
    money,
    must,
    codeOf,
    spoolOf,
    cliInit,
    finalAnswer: FINAL_ANSWER,
    model: MODEL,
    upstreamModel: CLI_MODEL,
    candidate: CANDIDATE,
  });
  const proofs = [
    (await import("./lib/boxKeeperOwnedChildrenProof.js")).proveKeeperOwnedChildren(CANDIDATE),
    expectReceipt(
      proveSkillContinuation(ctx, api),
      "[ocv5-303-skill-continuation] PASS — a Skill launch with its injected body continues",
    ),
    expectReceipt(
      proveParallelSkillBodies(ctx, api),
      "[ocv5-314-parallel-skill-bodies] PASS — each parallel Skill body joins its own launch",
    ),
    expectReceipt(
      proveSkillBudgetTail(ctx, api),
      "[ocv5-317-skill-budget-tail] PASS — a Skill step followed by the CCB budget tail continues",
    ),
    expectReceipt(
      provePendingUser(api),
      "[ocv5-499-pending-user] PASS — the full delegated goal and late tool announcement reach the same current stdin without changing canonical bytes or completed tool history",
    ),
    expectReceipt(
      await proveLocalCatalogOwner(api),
      "[ocv5-518-local-catalog-owner] PASS — the trusted owner reaches a cold delegate descriptor after legacy LKG upgrade while the original v1 token remains accepted",
    ),
    expectReceipt(
      proveImageCaption(ctx, api),
      "[ocv5-302-image-caption] PASS — a resized Read image continues when the caption is proven by the image",
    ),
    expectReceipt(
      proveParallelImageCaption(ctx, api),
      "[ocv5-334-parallel-image-caption] PASS — one caption among parallel image results joins the image it describes",
    ),
    expectReceipt(
      proveForeignToolHistory(api),
      "[ocv5-337-foreign-tool-history] PASS — tool history from another model is admitted and staged under paired Box tool ids",
    ),
    expectReceipt(
      await proveGptWebCitationMarkers(CANDIDATE),
      "[ocv5-584-gpt-web-citation-markers] PASS — ChatGPT Web citation markers cut across SSE frames never reach a text delta and a known source becomes a link",
    ),
    expectReceipt(
      await proveCliRepaired(api),
      "[ocv5-509-cli-repaired-tool-input] PASS — a tool call the CLI records and runs unicode-repaired hands off the model's own input, and any other difference is still refused",
    ),
    expectReceipt(
      await proveResultRewriteEcho(ctx, api),
      "[ocv5-302-result-rewrite-echo] PASS — a phone screenshot is published fitted and its echo binds byte for byte",
    ),
    expectReceipt(
      await proveCliRejectedCall(ctx, api),
      "[ocv5-301-cli-rejected-call] PASS — a call the CLI rejects is retried inside one visible turn",
    ),
    expectReceipt(
      await proveMixedCallTurnCut(ctx, api),
      "[inc-20261006-mixed-call-turn-cut] PASS — a message that mixes an exposed call with hidden ones hands off the exposed call and the next round takes the CLI own answers to the hidden ones",
    ),
    expectReceipt(
      await (await import("./lib/boxCapacityHeldProof.js")).proveCapacityHeldReleased(CANDIDATE),
      "[ocv5-649-capacity-held-ghost] PASS — a run gone from the Box is released on its second look through the real exec transport, and its 409 BOX_CAPACITY_HELD is box_capacity_held on wire and tape and never automatically recovered",
    ),
    expectReceipt(
      await proveSpoolReadTransient(ctx, api),
      "[ocv5-306-spool-read-transient] PASS — a dropped spool read is read again at the same offset",
    ),
    expectReceipt(
      await proveBoxCliFollowUpTurn(ctx, api),
      "[ocv5-315-box-cli-follow-up-turn] PASS — follow-up turns reuse the box runner without recycling",
    ),
    await proveCliVersionRead(api),
    expectReceipt(
      proveFreshProjectsDir(ctx, api),
      "[ocv5-310-fresh-projects-dir] PASS — history stages on a Box whose Claude has no projects directory yet",
    ),
    expectReceipt(
      await proveSandInstallNotResent(ctx, api),
      "[ocv5-314-sand-install-resend] PASS — an installer the Box accepted is not sent again to the same Box host process",
    ),
    expectReceipt(
      await proveSandInstallerHostF95dbfb(ctx, api),
      "[inc-20261007-sand-installer-host-f95dbfb] PASS — the installer patches the f95dbfb host with its relay route before the proxy gate and only the gateway token reaches it",
    ),
    expectReceipt(
      await proveSandInstallerHostF1727e3(ctx, api),
      "[inc-20261011-sand-installer-host-f1727e3] PASS — the installer patches the f1727e3 host, still refuses any other change to its auth gate, and only the gateway token reaches the relay",
    ),
    expectReceipt(
      await (await import("./lib/boxRunCleanupProof.js")).proveRunCleanupToolResults(CANDIDATE),
      "[ocv5-645-run-cleanup-tool-results] PASS — a recovered run whose CLI wrote a session tool-results tree finishes its privacy cleanup instead of retrying it forever, and any other folder there stays refused",
    ),
    ...(await withJournalDatabase(database, async (db) => [
      expectReceiptPrefix(
        await (await import("./lib/boxContextTransportProof.js")).proveContextTransport(CANDIDATE, db),
        "[ocv5-607-lossless-context-transport] PASS",
      ),
      expectReceipt(
        await proveRejectedStreamWedge(ctx, api, db),
        "[ocv5-300-rejected-stream-wedge] PASS — a rejected stream whose CLI finished settles unbilled and the next message runs",
      ),
      expectReceipt(
        await proveReplayPendingAfterCut(ctx, api, db),
        "[ocv5-306-replay-pending-after-cut] PASS — a retry waits for the still-finishing Box call and replays its real result",
      ),
      expectReceipt(
        await proveRecoveredToolExchange(ctx, api, db),
        "[ocv5-304-recovered-tool-exchange] PASS — a recovery turn stops the orphaned run and continues its tool exchange once",
      ),
      expectReceiptPrefix(
        await (await import("./lib/boxStaleRecoveryProof.js")).proveStoppedRecoveryClaim({
          api,
          db,
          boxTurn,
          prechecked,
          journalRow,
          must,
          spoolOf,
          cliInit,
          FINAL_ANSWER,
        }),
        "[box-stopped-recovery-claim] PASS",
      ),
      expectReceipt(
        await proveRejectBlocksNextMessage(ctx, api, db),
        "[ocv5-315-reject-blocks-next-message] PASS — a rejected continuation stops the parked Box turn and the next message passes submit",
      ),
      expectReceipt(
        await proveConfigChangedBlocksNextMessage(ctx, api, db),
        "[ocv5-486-config-change-pins-box-session] PASS — a config-changed continuation reject stops the parked Box turn and the next message passes submit",
      ),
      expectReceipt(
        await proveIdleNoSummary(ctx, api, db),
        "[ocv5-319-idle-no-summary] PASS — an idle turn that ends without a summary leaves evidence and the session is released",
      ),
      expectReceipt(
        await (await import("./lib/tapeJobTerminalProof.js")).proveTapeJobTerminals(CANDIDATE, db),
        "[ocv5-663-tape-job-terminals] PASS — failed tape jobs stop at 8/30, held jobs stay fenced and alerts share one daily job key",
      ),
      expectReceipt(
        await proveAnsweredExchangePrompt(ctx, api, db),
        "[ocv5-322-answered-exchange-prompt] PASS — a prompt merged behind an answered tool exchange runs as a new invocation over that exchange",
      ),
      expectReceipt(
        await proveReadPdfDocument({ api, db, boxTurn, prechecked, journalRow, must, spoolOf, cliInit, FINAL_ANSWER }),
        "[ocv5-571-read-pdf-document] PASS — a PDF Read result with its document block runs fresh with the PDF inside its result, never 409",
      ),
      expectReceipt(
        await proveWaitingHandoffSuperseded(ctx, api, db),
        "[inc-20261011-tool-409-superseded] PASS — tool results followed by text Claude Code added run fresh after the waiting handoff is stopped, never 409",
      ),
      expectReceipt(
        await proveResumeUnsentParked(ctx, api, db),
        "[ocv5-323-resume-unsent-parked] PASS — a run parked behind a publish that never left is stopped and its session continues",
      ),
      expectReceipt(
        await proveUnknownNeverClosed(ctx, api, db),
        "[ocv5-313-unknown-never-closed] PASS — the 2.1.288 image echo continues and an abandoned unknown run is stopped or expired so its session continues",
      ),
      expectReceipt(
        await proveSyntheticTurnHeld(ctx, api, db),
        "[inc-20261006-synthetic-turn-held] PASS — a stream with the CLI's own synthetic turn settles unbilled and the next message runs",
      ),
      expectReceipt(
        await proveUpstreamRefusal(uid4Context(db)),
        "[inc-20261006-upstream-refusal] PASS — a CLI usage-limit refusal settles unbilled at once, its retries are not seen as still resolving, and the next message runs",
      ),
      expectReceipt(
        await proveNativeResumedStop(ctx, api, db),
        "[ocv5-334-native-resume-stop] PASS — a native-resumed run whose keeper runs in the transcript run directory is stopped",
      ),
      await proveUid4FirstFailurePreserved(uid4Context(db)),
      await proveUid4StoppedWorkerConverges(uid4Context(db)),
      expectReceipt(
        await proveOutputLimitResume(ctx, api, db),
        "[inc-20261010-output-limit-resume] PASS — a message the CLI resumed after max_tokens reaches the client as one answer and both calls are journaled for billing",
      ),
      expectReceiptPrefix(
        await (await import("./lib/boxExec417Proof.js")).proveExec417Released(
          { api, db, boxTurn, boxHost, prechecked, journalRow, must, codeOf, spoolOf, cliInit, FINAL_ANSWER, BRIDGE_CALL },
          CANDIDATE,
        ),
        "[ocv5-762-exec-417-wedge] PASS",
      ),
      expectReceipt(
        await proveProcessAbsentReleased(ctx, api, db),
        "[ocv5-488-process-absent-released] PASS — a parked run whose processes are gone from the Box is released on two looks without its age or any money change, and an unsettled one is held and alerted",
      ),
      expectReceipt(
        await proveIdleProofStopsParkedTurn(ctx, api, db),
        "[ocv5-488-idle-proof-stops-parked-turn] PASS — a turn the container has ended stops its parked Box leaf on the next idle read and the next message passes",
      ),
      expectReceipt(
        await proveContainerRebuiltStopsParkedTurn(ctx, api, db),
        "[ocv5-488-container-rebuilt-stops-parked-turn] PASS — a handoff whose container was rebuilt is stopped and the new container's next message runs, while one in the active container is left alone",
      ),
      ...expectReceipts(await proveAnyRefusalStopsParkedTurn(ctx, api, db), [
        "[ocv5-488-any-refusal-stops-parked-turn] PASS — a refusal before Box of any code stops the parked Box turn, and a 5xx leaves the run to finish and deliver its answer",
        "[ocv5-509-replay-rejection-ends-turn] PASS — a re-read Box run the protocol refuses ends the turn as a refusal and stops the parked run, not a retried 503",
      ]),
    ])),
    ...expectReceipts(await proveFinalizedTurnRecovery(ctx, api, database), [
      "[ocv5-317-settled-tools-auto-resume] PASS — a model failure after settled tools schedules the automatic checkpoint continuation",
      "[ocv5-321-leftover-tool-frames] PASS — settled tools whose live frames are still present pair by id and the checkpoint continuation is scheduled",
      "[ocv5-571-empty-recovery-cli-result] PASS — an empty recovery whose CLI result event repeats the session usage keeps the short budget of three",
    ]),
    expectReceipt(
      await proveRefusedRecoveryClosed(ctx, api, database),
      "[ocv5-509-refused-recovery-closed] PASS — a recovery paused before it ran ends its turn with a visible card once nothing will run it on, and an answered chain is left alone",
    ),
    expectReceipt(
      await (await import("./lib/serviceRestartFoldProof.js")).proveRestartTapeFold(CANDIDATE, api.tape, (run) =>
        withSessionsBackend(ctx, api, database, run),
      ),
      "[ocv5-646-restart-tape-fold] PASS — a boot-recovery SERVICE_RESTART tape keeps the answer and tool steps the dispatch streamed, after its live frames are pruned",
    ),
  ];
  await cleanUp();
  clearTimeout(deadline);
  process.stdout.write(`${JSON.stringify({ ok: true, expectSha, candidate: CANDIDATE, proofs })}\n`);
}

main().catch(async (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  // OCV5-557: the release retries a known flake only when every [gate-failure] line is one
  console.error(`[gate-failure] ${message.split("\n")[0]}`);
  await Promise.race([
    cleanUp().catch((failure: unknown) => {
      console.error(String(failure));
      console.error(`[gate-failure] cleanup ${String(failure).split("\n")[0]}`);
    }),
    tick(8_000),
  ]);
  process.exit(1);
});
