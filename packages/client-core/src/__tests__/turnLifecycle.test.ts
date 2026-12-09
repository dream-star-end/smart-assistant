import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSession } from "../chat/model";
import {
  IDLE_TURN_PHASE,
  type TurnLifecyclePhase,
  canEmitTerminalErrorCard,
  isTurnPhaseActive,
  isTurnPhaseInFlight,
  selectTurnActivitySnapshot,
  syncSessionTurnPhase,
  transitionTurnPhase,
} from "../chat/turnLifecycle";

const run = (events: Parameters<typeof transitionTurnPhase>[1][], from: TurnLifecyclePhase = IDLE_TURN_PHASE) =>
  events.reduce(transitionTurnPhase, from);

describe("TurnLifecyclePhase state machine (pure Node)", () => {
  it("walks idle → queued → admitted → streaming → terminal(completed)", () => {
    const phase = run([
      { type: "enqueue", clientMessageId: "c1", enqueuedAt: 1 },
      { type: "admit", clientMessageId: "c1", startedAt: 2 },
      { type: "frame", clientMessageId: "c1", now: 3, hasPlated: true },
      { type: "frame", clientMessageId: "c1", now: 4 },
      { type: "finish", outcome: "completed", settledAt: 5 },
    ]);
    assert.deepEqual(phase, { kind: "terminal", clientMessageId: "c1", outcome: "completed", settledAt: 5 });
    assert.equal(isTurnPhaseActive(phase), false);
  });

  it("keeps hasPlated sticky and startedAt stable across frames", () => {
    const phase = run([
      { type: "admit", clientMessageId: "c1", startedAt: 2 },
      { type: "frame", clientMessageId: "c1", now: 3, hasPlated: true },
      { type: "frame", clientMessageId: "c1", now: 9 },
    ]);
    assert.deepEqual(phase, { kind: "streaming", clientMessageId: "c1", startedAt: 2, lastFrameAt: 9, hasPlated: true });
  });

  it("a second terminal error for the same turn is idempotent (no double failure card)", () => {
    const err = { code: "X" } as never;
    const first = run([
      { type: "frame", clientMessageId: "c1", now: 1 },
      { type: "defer_recovery", clientMessageId: "c1", graceDeadlineAt: 50, now: 2, candidateError: err },
      { type: "recovery_settled_error", settledAt: 60 },
    ]);
    assert.equal(first.kind, "terminal");
    assert.equal(canEmitTerminalErrorCard(first, "c1"), false);
    assert.equal(canEmitTerminalErrorCard(first, "c2"), true);
    const again = transitionTurnPhase(first, { type: "finish", clientMessageId: "c1", outcome: "error", settledAt: 99 });
    assert.equal(again, first);
    // authoritative completed may still supersede a prior error
    const healed = transitionTurnPhase(first, { type: "finish", clientMessageId: "c1", outcome: "completed", settledAt: 100 });
    assert.equal(healed.kind === "terminal" && healed.outcome, "completed");
  });

  it("recovery adoption inside the grace window returns to admitted, never terminal", () => {
    const phase = run([
      { type: "frame", clientMessageId: "c1", now: 1 },
      { type: "defer_recovery", clientMessageId: "c1", graceDeadlineAt: 50, now: 2 },
      { type: "recovery_adopted", clientMessageId: "c1", startedAt: 3 },
    ]);
    assert.equal(phase.kind, "admitted");
    assert.equal(isTurnPhaseInFlight(phase), true);
  });

  it("a different turn cannot hijack an in-flight one", () => {
    const streaming = run([{ type: "frame", clientMessageId: "c1", now: 1 }]);
    assert.equal(transitionTurnPhase(streaming, { type: "enqueue", clientMessageId: "c2", enqueuedAt: 2 }), streaming);
    assert.equal(transitionTurnPhase(streaming, { type: "finish", clientMessageId: "c2", outcome: "error", settledAt: 3 }), streaming);
    assert.equal(transitionTurnPhase(streaming, { type: "reset" }), IDLE_TURN_PHASE);
  });

  it("late frames after terminal do not resurrect a settled turn", () => {
    const done = run([{ type: "finish", clientMessageId: "c1", outcome: "interrupted", settledAt: 1 }]);
    assert.equal(transitionTurnPhase(done, { type: "frame", clientMessageId: "c1", now: 2 }), done);
  });
});

describe("selectTurnActivitySnapshot + syncSessionTurnPhase (pure Node)", () => {
  it("projects an in-flight session and stops the clock at terminal", () => {
    const sess = createSession({ id: "s1", agentId: "a" });
    assert.equal(selectTurnActivitySnapshot(undefined).active, false);
    assert.equal(selectTurnActivitySnapshot(sess).active, false);

    syncSessionTurnPhase(sess, { type: "admit", clientMessageId: "c1", startedAt: 1000 });
    assert.equal(sess._sendingInFlight, true);
    const live = selectTurnActivitySnapshot(sess);
    assert.equal(live.active, true);
    assert.equal(live.terminal, false);
    assert.equal(live.startedAt, 1000);
    assert.equal(live.clientMessageId, "c1");

    syncSessionTurnPhase(sess, { type: "finish", outcome: "completed", settledAt: 2000 });
    assert.equal(sess._sendingInFlight, false);
    const done = selectTurnActivitySnapshot(sess);
    assert.equal(done.active, false);
    assert.equal(done.terminal, true);
    assert.equal(done.settledAt, 2000);
    assert.equal(done.terminalOutcome, "completed");
    assert.equal(done.turnStatus, null);
  });
});
