/**
 * Swarm 蜂群操控指令(并发锁 / 诚实终止协议 / 会话 HTTP 路由 / 高阶剧本模板)单测(OCV5-828 R2 · B5 + B8)。
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/swarmCommand.test.ts
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, it } from "node:test";
import { readAntigravitySwarmSnapshot } from "../engine/antigravitySwarmWatcher.js";
import {
  discoverLatestSwarmDirectory,
  expandSwarmPlaybook,
  getSwarmPlaybook,
  handleSwarmCommandRoute,
  injectSwarmDirective,
  isForkedWorkerGhostSwarm,
  listSwarmPlaybooks,
  listValidSwarmDirectories,
  parseSwarmControlCommand,
  resolveCoordinatorSwarmIdInBrain,
  terminateSwarmMember,
  type SwarmWakeTargetContext,
} from "../swarmCommand.js";

const COORD_CONV = "11111111-1111-4111-8111-111111111111";

function setupSwarmFixture(brainDir: string): string {
  const swarmDir = path.join(brainDir, COORD_CONV, ".system_generated", "swarm");
  mkdirSync(swarmDir, { recursive: true });
  writeFileSync(
    path.join(swarmDir, "members.json"),
    JSON.stringify(
      {
        title: "测试蜂群",
        members: {
          coordinator: { conversation_id: COORD_CONV, role: "coordinator", killed: false },
          "worker-1": { conversation_id: "22222222-2222-4222-8222-222222222222", role: "worker", killed: false },
          "dead-worker": { role: "worker", killed: true },
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    path.join(swarmDir, "board.jsonl"),
    `${JSON.stringify({ seq: 1, agent: "coordinator", channel: "main", text: "@worker-1 开始执行", time: "2026-11-21T00:00:00.000Z" })}\n`,
  );
  return swarmDir;
}

function makeReq(opts: { method: string; url: string; body?: unknown; userId?: string }): IncomingMessage {
  const payload = opts.body !== undefined ? JSON.stringify(opts.body) : "";
  const req = Readable.from(payload ? [Buffer.from(payload)] : []) as unknown as IncomingMessage;
  req.method = opts.method;
  req.url = opts.url;
  req.headers = {
    ...(opts.userId ? { "x-test-uid": opts.userId } : {}),
    ...(payload ? { "content-type": "application/json" } : {}),
  };
  return req;
}

function makeRes() {
  let status = 200;
  const chunks: Buffer[] = [];
  const res = {
    get statusCode() {
      return status;
    },
    set statusCode(v: number) {
      status = v;
    },
    setHeader() {},
    end(chunk?: string | Buffer) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    },
  } as unknown as ServerResponse;
  return {
    res,
    status: () => status,
    json: () => JSON.parse(Buffer.concat(chunks).toString("utf8")),
  };
}

it("resident stall alerts preserve the abort fence and cannot claim human identity or request IDs", async () => {
  const { residentSwarm } = await import("../engine/antigravity/residentSwarm.js");
  const { engineSwarmReads } = await import("../engine/swarmMcpView.js");
  assert.equal(residentSwarm.delegates, engineSwarmReads.delegates);
  assert.equal(residentSwarm.lookupMcpContext, engineSwarmReads.lookupMcpContext);
  const brainDir = mkdtempSync(path.join(tmpdir(), "oc-stall-delivery-"));
  try {
    const dir = setupSwarmFixture(brainDir);
    let aborted = true;
    let wakes = 0;
    const alert = {
      brainDir, conversationId: COORD_CONV, target: "coordinator", message: "Resume",
      channel: "main", sender: "human", controlKind: "stall" as const,
      idempotencyKey: "human-replay", requestId: "user-provided", shouldAbort: () => aborted,
      wakeTarget: () => { wakes++; return { status: "board_only_unwoken" as const }; },
    };
    const stopped = await residentSwarm.postStallAlert(alert);
    assert.equal(stopped.ok, false);
    if (!stopped.ok) assert.equal(stopped.code, "ABORTED");
    assert.equal(wakes, 0);
    aborted = false;
    assert.equal((await residentSwarm.postStallAlert(alert)).ok, true);
    assert.equal(wakes, 1);
    const rows = readFileSync(path.join(dir, "board.jsonl"), "utf8").trim().split("\n");
    assert.equal(rows.length, 2);
    const row = JSON.parse(rows[1]!);
    assert.equal(row.agent, "gateway-monitor");
    assert.equal(row.control.kind, "stall");
    assert.equal(row.request_id, undefined);
  } finally {
    rmSync(brainDir, { recursive: true, force: true });
  }
});

describe("injectSwarmDirective", () => {
  it("injects @coordinator and @member directives into board.jsonl with monotonic seq under lock", async () => {
    const brainDir = mkdtempSync(path.join(tmpdir(), "oc-swarm-cmd-"));
    try {
      setupSwarmFixture(brainDir);

      const r1 = await injectSwarmDirective({
        brainDir,
        conversationId: COORD_CONV,
        target: "coordinator",
        message: "请优先收口单测再进入文档阶段",
        now: Date.parse("2026-11-21T01:00:00.000Z"),
      });
      assert.equal(r1.ok, true);
      if (r1.ok) {
        assert.equal(r1.seq, 2);
        assert.ok(r1.text.startsWith("@coordinator "));
        assert.deepEqual(r1.mentions, ["coordinator"]);
      }

      const r2 = await injectSwarmDirective({
        brainDir,
        conversationId: COORD_CONV,
        target: "@worker-1",
        message: "@worker-1 注意不要修改 handlers.ts",
        now: Date.parse("2026-11-21T01:01:00.000Z"),
      });
      assert.equal(r2.ok, true);
      if (r2.ok) assert.equal(r2.seq, 3);

      const snap = readAntigravitySwarmSnapshot({
        brainDir,
        conversationId: COORD_CONV,
        phase: "running",
        revision: 1,
      });
      assert.equal(snap?.totalPosts, 3);
      assert.equal(snap?.posts[1]?.agent, "human");
      assert.equal(snap?.posts[2]?.seq, 3);
      assert.match(snap?.posts[1]?.time ?? "", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      assert.equal(Date.parse(snap?.posts[1]?.time ?? ""), Date.parse("2026-11-21T01:00:00.000Z"));
      assert.equal(snap?.posts[2]?.time, "2026-11-21T01:01:00Z");
    } finally {
      rmSync(brainDir, { recursive: true, force: true });
    }
  });

  it("P2-09: shouldAbort fence skips board append when cancelled before or while waiting for .board.lock", async () => {
    const brainDir = mkdtempSync(path.join(tmpdir(), "oc-swarm-abort-"));
    try {
      const swarmDir = setupSwarmFixture(brainDir);

      // 1. Pre-cancelled directive returns ABORTED without touching board.jsonl
      const preAborted = await injectSwarmDirective({
        brainDir,
        conversationId: COORD_CONV,
        target: "coordinator",
        message: "stale stall alert",
        shouldAbort: () => true,
      });
      assert.equal(preAborted.ok, false);
      if (!preAborted.ok) assert.equal(preAborted.code, "ABORTED");

      // 2. Cancelled while waiting on .board.lock aborts inside lock before committing
      const lockPath = path.join(swarmDir, ".board.lock");
      writeFileSync(lockPath, "999999:0\n");
      let cancelled = false;
      setTimeout(() => {
        cancelled = true;
        rmSync(lockPath, { force: true });
      }, 45);
      const midAborted = await injectSwarmDirective({
        brainDir,
        conversationId: COORD_CONV,
        target: "coordinator",
        message: "late stall alert after turn end",
        lockTimeoutMs: 1_000,
        shouldAbort: () => cancelled,
      });
      assert.equal(midAborted.ok, false);
      if (!midAborted.ok) assert.equal(midAborted.code, "ABORTED");

      const lines = readFileSync(path.join(swarmDir, "board.jsonl"), "utf8").trim().split("\n");
      assert.equal(lines.length, 1, "aborted directives must never append to board.jsonl");
    } finally {
      rmSync(brainDir, { recursive: true, force: true });
    }
  });

  it("rejects killed/unknown targets, invalid conversationId, and symlinked board.jsonl", async () => {
    const brainDir = mkdtempSync(path.join(tmpdir(), "oc-swarm-sec-"));
    const outside = mkdtempSync(path.join(tmpdir(), "oc-swarm-out-"));
    try {
      const swarmDir = setupSwarmFixture(brainDir);

      const killedRes = await injectSwarmDirective({
        brainDir,
        conversationId: COORD_CONV,
        target: "dead-worker",
        message: "wake up",
      });
      assert.equal(killedRes.ok, false);
      if (!killedRes.ok) assert.equal(killedRes.code, "MEMBER_ALREADY_KILLED");

      const unknownRes = await injectSwarmDirective({
        brainDir,
        conversationId: COORD_CONV,
        target: "ghost",
        message: "hello",
      });
      assert.equal(unknownRes.ok, false);
      if (!unknownRes.ok) assert.equal(unknownRes.code, "MEMBER_NOT_FOUND");

      const badConv = await injectSwarmDirective({
        brainDir,
        conversationId: "../escape",
        target: "coordinator",
        message: "hello",
      });
      assert.equal(badConv.ok, false);
      if (!badConv.ok) assert.equal(badConv.code, "INVALID_CONVERSATION_ID");

      const outsideBoard = path.join(outside, "evil.jsonl");
      writeFileSync(outsideBoard, "");
      rmSync(path.join(swarmDir, "board.jsonl"));
      symlinkSync(outsideBoard, path.join(swarmDir, "board.jsonl"));

      const symRes = await injectSwarmDirective({
        brainDir,
        conversationId: COORD_CONV,
        target: "coordinator",
        message: "stop",
      });
      assert.equal(symRes.ok, false);
      if (!symRes.ok) assert.equal(symRes.code, "SYMLINK_REJECTED");
    } finally {
      rmSync(brainDir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("P1-1: serializes concurrent directives via async queue, backs off on external .board.lock without blocking event loop, rejects lock symlinks, and handles >4MB boards", async () => {
    const brainDir = mkdtempSync(path.join(tmpdir(), "oc-swarm-async-lock-"));
    const outside = mkdtempSync(path.join(tmpdir(), "oc-swarm-lock-out-"));
    try {
      const swarmDir = setupSwarmFixture(brainDir);

      // 1. 12 concurrent directives on same swarmDir produce unique monotonic seq 2..13
      const results = await Promise.all(
        Array.from({ length: 12 }, (_, idx) =>
          injectSwarmDirective({
            brainDir,
            conversationId: COORD_CONV,
            target: "worker-1",
            message: `并发消息 #${idx}`,
            now: Date.parse("2026-11-21T03:00:00.000Z") + idx * 1000,
          }),
        ),
      );
      const seqs = results.map((r) => {
        assert.equal(r.ok, true);
        return r.ok ? r.seq : -1;
      });
      assert.deepEqual(
        [...seqs].sort((a, b) => a - b),
        [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
      );

      // 2. External .board.lock held for 60ms: async backoff waits without blocking timers
      const lockPath = path.join(swarmDir, ".board.lock");
      writeFileSync(lockPath, "999999:0\n");
      let timerTicks = 0;
      const tickInterval = setInterval(() => {
        timerTicks += 1;
      }, 10);
      setTimeout(() => {
        rmSync(lockPath, { force: true });
      }, 60);
      try {
        const waitedRes = await injectSwarmDirective({
          brainDir,
          conversationId: COORD_CONV,
          target: "coordinator",
          message: "等待锁释放后写入",
          lockTimeoutMs: 1_000,
        });
        assert.equal(waitedRes.ok, true);
        if (waitedRes.ok) assert.equal(waitedRes.seq, 14);
        assert.ok(timerTicks >= 1, "async lock wait must not freeze the Node.js event loop");
      } finally {
        clearInterval(tickInterval);
      }

      // 3. Symlinked .board.lock is rejected fail-closed
      const evilLock = path.join(outside, "evil.lock");
      writeFileSync(evilLock, "x");
      symlinkSync(evilLock, lockPath);
      const symLockRes = await injectSwarmDirective({
        brainDir,
        conversationId: COORD_CONV,
        target: "coordinator",
        message: "must reject lock symlink",
        lockTimeoutMs: 200,
      });
      assert.equal(symLockRes.ok, false);
      if (!symLockRes.ok) assert.equal(symLockRes.code, "SYMLINK_REJECTED");
      rmSync(lockPath, { force: true });

      // 4. Large >4.5MB board.jsonl succeeds via O(1) tail scan without hitting legacy 4MB wall
      const bigFiller = "长讨论板内容".repeat(400);
      const chunks: string[] = [];
      let seq = 1;
      let bytes = 0;
      while (bytes < 4.6 * 1024 * 1024) {
        const line = `${JSON.stringify({ seq, agent: "worker-1", channel: "main", text: bigFiller })}\n`;
        chunks.push(line);
        bytes += Buffer.byteLength(line, "utf8");
        seq += 1;
      }
      writeFileSync(path.join(swarmDir, "board.jsonl"), chunks.join(""), "utf8");
      const lastSeqBefore = seq - 1;
      const bigBoardRes = await injectSwarmDirective({
        brainDir,
        conversationId: COORD_CONV,
        target: "coordinator",
        message: "超大讨论板续写测试",
      });
      assert.equal(bigBoardRes.ok, true);
      if (bigBoardRes.ok) assert.equal(bigBoardRes.seq, lastSeqBefore + 1);
    } finally {
      rmSync(brainDir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("B8: terminateSwarmMember honest status protocol (requested vs confirmed vs already_killed)", () => {
  it("posts @coordinator kill request without falsely mutating members.json, reports confirmed only with executor receipt, and fails loudly on board error", async () => {
    const brainDir = mkdtempSync(path.join(tmpdir(), "oc-swarm-kill-"));
    const outside = mkdtempSync(path.join(tmpdir(), "oc-swarm-kill-out-"));
    try {
      const swarmDir = setupSwarmFixture(brainDir);

      // Refuses coordinator termination
      const coordKill = await terminateSwarmMember({
        brainDir,
        conversationId: COORD_CONV,
        memberName: "coordinator",
      });
      assert.equal(coordKill.ok, false);
      if (!coordKill.ok) assert.equal(coordKill.code, "CANNOT_KILL_COORDINATOR");

      // Without executor confirmation → status === 'requested', members.json NOT overwritten!
      const reqRes = await terminateSwarmMember({
        brainDir,
        conversationId: COORD_CONV,
        memberName: "worker-1",
        reason: "陷入重复编译循环",
        now: Date.parse("2026-11-21T02:00:00.000Z"),
      });
      assert.equal(reqRes.ok, true);
      if (reqRes.ok) {
        assert.equal(reqRes.status, "requested");
        assert.equal(reqRes.alreadyKilled, false);
        assert.equal(reqRes.noticeSeq, 2);
      }
      const rosterUnchanged = JSON.parse(readFileSync(path.join(swarmDir, "members.json"), "utf8")) as {
        members: Record<string, { killed: boolean }>;
      };
      assert.equal(rosterUnchanged.members["worker-1"]?.killed, false);

      // With authoritative executor confirmation → status === 'confirmed'
      const confRes = await terminateSwarmMember({
        brainDir,
        conversationId: COORD_CONV,
        memberName: "worker-1",
        reason: "确认终止",
        confirmByExecutor: () => true,
      });
      assert.equal(confRes.ok, true);
      if (confRes.ok) {
        assert.equal(confRes.status, "confirmed");
        assert.equal(confRes.noticeSeq, 3);
      }

      // Already killed member → status === 'already_killed'
      const deadRes = await terminateSwarmMember({
        brainDir,
        conversationId: COORD_CONV,
        memberName: "dead-worker",
      });
      assert.equal(deadRes.ok, true);
      if (deadRes.ok) {
        assert.equal(deadRes.status, "already_killed");
        assert.equal(deadRes.alreadyKilled, true);
      }

      // Board write failure MUST NOT be swallowed!
      const evilBoard = path.join(outside, "evil.jsonl");
      writeFileSync(evilBoard, "");
      rmSync(path.join(swarmDir, "board.jsonl"));
      symlinkSync(evilBoard, path.join(swarmDir, "board.jsonl"));
      const failRes = await terminateSwarmMember({
        brainDir,
        conversationId: COORD_CONV,
        memberName: "worker-1",
      });
      assert.equal(failRes.ok, false);
      if (!failRes.ok) assert.equal(failRes.code, "SYMLINK_REJECTED");
    } finally {
      rmSync(brainDir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("B5: handleSwarmCommandRoute (POST /api/sessions/:id/swarm/command)", () => {
  it("authenticates uid, enforces session ownership, rejects client brainDir, and dispatches steer/kill/playbook", async () => {
    const brainDir = mkdtempSync(path.join(tmpdir(), "oc-swarm-route-"));
    try {
      setupSwarmFixture(brainDir);

      const deps = {
        authenticate: async (req: IncomingMessage) => {
          const uid = req.headers["x-test-uid"];
          return typeof uid === "string" ? { id: uid } : null;
        },
        resolveSessionSwarm: async (uid: string, sessionId: string) => {
          if (sessionId !== "sess-1") return null;
          if (uid !== "user-a") return "forbidden" as const;
          return { brainDir, conversationId: COORD_CONV };
        },
      };

      // 401 unauthenticated
      const r401 = makeRes();
      await handleSwarmCommandRoute(
        makeReq({ method: "POST", url: "/api/sessions/sess-1/swarm/command", body: { action: "steer" } }),
        r401.res,
        deps,
      );
      assert.equal(r401.status(), 401);

      // 403 unowned session
      const r403 = makeRes();
      await handleSwarmCommandRoute(
        makeReq({
          method: "POST",
          url: "/api/sessions/sess-1/swarm/command",
          userId: "user-b",
          body: { action: "steer", target: "coordinator", message: "hi" },
        }),
        r403.res,
        deps,
      );
      assert.equal(r403.status(), 403);

      // 400 client-supplied brainDir rejected!
      const r400 = makeRes();
      await handleSwarmCommandRoute(
        makeReq({
          method: "POST",
          url: "/api/sessions/sess-1/swarm/command",
          userId: "user-a",
          body: { action: "steer", target: "coordinator", message: "hi", brainDir: "/etc" },
        }),
        r400.res,
        deps,
      );
      assert.equal(r400.status(), 400);

      // 200 steer happy path
      const r200 = makeRes();
      await handleSwarmCommandRoute(
        makeReq({
          method: "POST",
          url: "/api/sessions/sess-1/swarm/command",
          userId: "user-a",
          body: { command: "/swarm-steer @worker-1 先跑单测" },
        }),
        r200.res,
        deps,
      );
      assert.equal(r200.status(), 200);
      assert.equal((r200.json() as { seq: number }).seq, 2);

      // 200 terminate request returns status='requested'
      const rKill = makeRes();
      await handleSwarmCommandRoute(
        makeReq({
          method: "POST",
          url: "/api/sessions/sess-1/swarm/command",
          userId: "user-a",
          body: { action: "terminate", memberName: "worker-1", reason: "stuck" },
        }),
        rKill.res,
        deps,
      );
      assert.equal(rKill.status(), 200);
      assert.equal((rKill.json() as { status: string }).status, "requested");
    } finally {
      rmSync(brainDir, { recursive: true, force: true });
    }
  });
});

describe("Swarm playbook templates & command parser", () => {
  it("ships 8 built-in engineering/research/decision/product templates and expands them cleanly by ID or Chinese title", async () => {
    const {
      CANONICAL_TRUSTED_PLAYBOOK_POLICIES,
      buildTrustedSwarmPlaybookPolicy,
      resolvePlaybookPolicyById,
      resolveTurnPlaybookPolicy,
    } = await import("../engine/swarmPlaybookExpand.js");
    const { SWARM_PLAYBOOK_IDS } = await import("@openclaude/protocol");

    const all = listSwarmPlaybooks();
    assert.equal(all.length, 8);
    assert.deepEqual(
      all.map((t) => t.id),
      [...SWARM_PLAYBOOK_IDS],
    );
    assert.deepEqual(
      all.map((t) => t.title),
      [
        "并行实现+验收",
        "多源文献深研+核验",
        "架构深度体检",
        "多方案对抗与圆桌评审",
        "论文写作+盲审+批判修订",
        "受控实验循环（防刷分）",
        "零硬伤科研深审（四层正交+反例法庭）",
        "新产品调研与 PRD 策划",
      ],
    );

    const councilTpl = getSwarmPlaybook("multi-option-review");
    assert.ok(councilTpl);
    assert.equal(councilTpl.category, "decision");
    for (const alias of ["方案评审", "多方案评审", "council", "圆桌评审", "option-review"]) {
      assert.equal(getSwarmPlaybook(alias)?.id, "multi-option-review");
    }
    const expandedCouncil = expandSwarmPlaybook("council", "微服务拆分 vs 模块化单体选型");
    assert.ok(expandedCouncil);
    assert.ok(expandedCouncil.prompt.includes("双提案独立盲答防锚定"));
    assert.ok(expandedCouncil.prompt.includes("跨家族五段对比（共识/矛盾/部分覆盖/独有洞见/盲点）"));
    assert.ok(expandedCouncil.prompt.includes("强制回滚预案"));

    const productPrd = getSwarmPlaybook("product-discovery-prd");
    assert.ok(productPrd);
    assert.equal(productPrd.category, "product");
    assert.equal(productPrd.title, "新产品调研与 PRD 策划");
    for (const alias of ["产品调研", "product-discovery", "prd-discovery", "需求策划", "竞品PRD"]) {
      assert.equal(getSwarmPlaybook(alias)?.id, "product-discovery-prd");
    }
    assert.deepEqual(
      productPrd.roles.map((r) => r.name),
      ["coordinator", "market-scout", "feasibility-analyst", "prd-architect"],
    );
    assert.ok(productPrd.roles.some((r) => r.name === "market-scout" && r.readOnly === true));
    assert.ok(productPrd.roles.some((r) => r.name === "feasibility-analyst" && r.readOnly === true));
    assert.ok(productPrd.roles.some((r) => r.name === "prd-architect" && !r.readOnly));
    assert.deepEqual(
      CANONICAL_TRUSTED_PLAYBOOK_POLICIES["product-discovery-prd"],
      buildTrustedSwarmPlaybookPolicy(productPrd),
    );
    assert.deepEqual(resolvePlaybookPolicyById("product-discovery-prd", getSwarmPlaybook), {
      playbookId: "product-discovery-prd",
      allWorkersReadOnly: false,
      readOnlyRoles: ["market-scout", "feasibility-analyst"],
    });
    assert.equal(
      resolveTurnPlaybookPolicy("/swarm-playbook arch-deep-audit 审查鉴权", "product-discovery-prd", getSwarmPlaybook)?.playbookId,
      "arch-deep-audit",
    );
    assert.equal(
      resolveTurnPlaybookPolicy("帮我规划新产品 PRD", "product-discovery-prd", getSwarmPlaybook)?.playbookId,
      "product-discovery-prd",
    );

    const writeReview = getSwarmPlaybook("research-write-review-revise");
    assert.ok(writeReview);
    assert.equal(writeReview.category, "research");
    assert.equal(getSwarmPlaybook("写审修")?.id, "research-write-review-revise");
    assert.ok(writeReview.roles.some((r) => r.name === "blind-reviewer" && r.readOnly === true));

    const expLoop = getSwarmPlaybook("research-controlled-exp-loop");
    assert.ok(expLoop);
    assert.equal(expLoop.category, "research");
    assert.equal(getSwarmPlaybook("防刷分实验循环")?.id, "research-controlled-exp-loop");
    assert.ok(expLoop.roles.some((r) => r.name === "eval-guardian" && r.readOnly === true));

    const sciAudit = getSwarmPlaybook("scientific-deep-audit");
    assert.ok(sciAudit);
    assert.equal(sciAudit.category, "research");
    assert.equal(sciAudit.title, "零硬伤科研深审（四层正交+反例法庭）");
    for (const alias of ["零硬伤深审", "物理硬伤审查", "scientific-deep-audit", "paper-deep-audit", "科研深审"]) {
      assert.equal(getSwarmPlaybook(alias)?.id, "scientific-deep-audit");
    }
    assert.deepEqual(
      sciAudit.channels.map((c) => c.name),
      ["main", "cleanroom", "slices", "redteam"],
    );
    assert.deepEqual(
      sciAudit.roles.map((r) => r.name),
      [
        "coordinator",
        "cleanroom-verifier",
        "physics-slice-auditor",
        "math-code-parity-auditor",
        "impact-regression-guard",
      ],
    );
    for (const name of [
      "cleanroom-verifier",
      "physics-slice-auditor",
      "math-code-parity-auditor",
      "impact-regression-guard",
    ]) {
      assert.ok(sciAudit.roles.some((r) => r.name === name && r.readOnly === true));
    }
    const expandedSci = expandSwarmPlaybook("零硬伤深审", "审查 128 页大地测量时空基准报告与 MATLAB 仿真代码");
    assert.ok(expandedSci);
    assert.ok(expandedSci.prompt.includes("oc-docx extract --latex"));
    assert.ok(expandedSci.prompt.includes("gpt-6.3-astra"));
    assert.ok(expandedSci.prompt.includes("gpt-6.2-sol"));
    assert.ok(expandedSci.prompt.includes("antigravity-gemini-4-neon"));
    assert.ok(expandedSci.prompt.includes("antigravity-gemini-4-carbon"));
    assert.ok(expandedSci.prompt.includes("MiniMax-M4"));
    assert.ok(!expandedSci.prompt.includes("grok-build"));
    assert.ok(expandedSci.prompt.includes("deepseek-v4-flash"));
    assert.ok(expandedSci.prompt.includes("非四大家族与弱档/轻量档"));
    assert.ok(!expandedSci.prompt.includes("DeepSeek-MiniMax-Qwen"));
    assert.ok(!expandedSci.prompt.includes("/ Claude /"));
    assert.ok(expandedSci.prompt.includes("oc-review verify"));
    assert.ok(expandedSci.prompt.includes("--unsafe-local-exec"));
    assert.ok(expandedSci.prompt.includes("OC_WITNESS_VERDICT"));
    assert.ok(expandedSci.prompt.includes("oc-review ledger init"));
    assert.ok(expandedSci.prompt.includes("--scientific-gate"));
    assert.ok(expandedSci.prompt.includes("chao1Residual<0.5"));
    assert.ok(expandedSci.prompt.includes("SymPy/Octave/pint/hypothesis"));

    for (const tpl of all) {
      assert.equal(getSwarmPlaybook(tpl.id)?.id, tpl.id);
      assert.equal(getSwarmPlaybook(tpl.title)?.id, tpl.id);
      const expanded = expandSwarmPlaybook(tpl.title, "重构科研引用引擎", {
        constraints: ["禁止修改 packages/web-react/**"],
      });
      assert.ok(expanded);
      assert.ok(expanded.prompt.includes(tpl.title));
      assert.ok(expanded.prompt.includes("重构科研引用引擎"));
      assert.ok(expanded.kickoffBoardMessage.startsWith("@all "));
      assert.ok(expanded.kickoffBoardMessage.includes("#seq"));
      assert.ok(expanded.prompt.includes("去中心化协作约定"));
      assert.ok(expanded.prompt.includes("P2P 交接"));
      assert.ok(expanded.prompt.includes("integrator"));
      assert.ok(expanded.roles.some((r) => r.role === "coordinator"));
    }

    const implVerify = getSwarmPlaybook("parallel-impl-verify");
    assert.ok(implVerify);
    assert.ok(implVerify.guardrails.some((g) => g.includes("P2P") && g.includes("#seq")));
    assert.ok(implVerify.workflow.some((w) => w.includes("@integrator")));

    assert.equal(expandSwarmPlaybook("unknown-template", "task"), null);
    assert.equal(expandSwarmPlaybook("parallel-impl-verify", "   "), null);
  });

  it("parses /swarm-steer, /swarm-kill, and /swarm-playbook operator commands", () => {
    assert.deepEqual(parseSwarmControlCommand("/swarm-steer @worker-1 请先补单测"), {
      kind: "steer",
      target: "worker-1",
      message: "请先补单测",
    });
    assert.deepEqual(parseSwarmControlCommand("/swarm-kill worker-1 卡死超时"), {
      kind: "kill",
      memberName: "worker-1",
      reason: "卡死超时",
    });
    assert.deepEqual(parseSwarmControlCommand("/swarm-playbook 架构深度体检 审查 gateway 鉴权边界"), {
      kind: "playbook",
      templateId: "架构深度体检",
      task: "审查 gateway 鉴权边界",
    });
    assert.equal(parseSwarmControlCommand("ordinary message"), null);
  });
});

describe("OCV5-932 honest wakeTarget contract across steer, terminate, and playbook", () => {
  it("extracts validated targetConversationId, reports wakeDelivery honestly, catches wake errors without failing board posts, and keeps legacy callers compatible", async () => {
    const brainDir = mkdtempSync(path.join(tmpdir(), "oc-swarm-wake-"));
    try {
      const swarmDir = setupSwarmFixture(brainDir);
      // Add a member with an invalid conversation_id to verify strict UUID validation
      const rosterPath = path.join(swarmDir, "members.json");
      const roster = JSON.parse(readFileSync(rosterPath, "utf8")) as {
        title: string;
        members: Record<string, Record<string, unknown>>;
      };
      roster.members["bad-conv-worker"] = { conversation_id: "not-a-uuid", role: "worker", killed: false };
      writeFileSync(rosterPath, JSON.stringify(roster, null, 2));

      // 1) Legacy caller omitting wakeTarget omits wakeDelivery/wakeDetail
      const legacyRes = await injectSwarmDirective({
        brainDir,
        conversationId: COORD_CONV,
        target: "worker-1",
        message: "legacy check",
      });
      assert.equal(legacyRes.ok, true);
      if (legacyRes.ok) {
        assert.equal("wakeDelivery" in legacyRes, false);
        assert.equal("wakeDetail" in legacyRes, false);
      }

      // 2) Woken callback receives validated targetConversationId from members.json
      const seenCtxs: SwarmWakeTargetContext[] = [];
      const wokenRes = await injectSwarmDirective({
        brainDir,
        conversationId: COORD_CONV,
        target: "worker-1",
        message: "check tests",
        wakeTarget: async (ctx) => {
          seenCtxs.push(ctx);
          return { status: "woken", detail: "remote_swarm_runtime" };
        },
      });
      assert.equal(wokenRes.ok, true);
      if (wokenRes.ok) {
        assert.equal(wokenRes.wakeDelivery, "woken");
        assert.equal(wokenRes.wakeDetail, "remote_swarm_runtime");
      }
      assert.equal(seenCtxs.length, 1);
      assert.equal(seenCtxs[0]?.target, "worker-1");
      assert.equal(seenCtxs[0]?.controlKind, "steer");
      assert.equal(seenCtxs[0]?.targetConversationId, "22222222-2222-4222-8222-222222222222");

      // 3) Invalid conversation_id is filtered out -> targetConversationId === undefined
      const invalidConvRes = await injectSwarmDirective({
        brainDir,
        conversationId: COORD_CONV,
        target: "bad-conv-worker",
        message: "hello",
        wakeTarget: (ctx) => {
          seenCtxs.push(ctx);
          return { status: "board_only_unwoken", detail: "native_worker_no_external_wake_channel" };
        },
      });
      assert.equal(invalidConvRes.ok, true);
      if (invalidConvRes.ok) {
        assert.equal(invalidConvRes.wakeDelivery, "board_only_unwoken");
        assert.equal(invalidConvRes.wakeDetail, "native_worker_no_external_wake_channel");
      }
      assert.equal(seenCtxs[1]?.targetConversationId, undefined);

      // 4) Throwing wakeTarget is caught cleanly -> board post stays ok with board_only_unwoken
      const throwRes = await injectSwarmDirective({
        brainDir,
        conversationId: COORD_CONV,
        target: "coordinator",
        message: "survive wake crash",
        wakeTarget: async () => {
          throw new Error("boom_wake_transport");
        },
      });
      assert.equal(throwRes.ok, true);
      if (throwRes.ok) {
        assert.equal(throwRes.wakeDelivery, "board_only_unwoken");
        assert.match(throwRes.wakeDetail ?? "", /^wake_handler_error:boom_wake_transport/);
      }
      assert.ok(readFileSync(path.join(swarmDir, "board.jsonl"), "utf8").includes("survive wake crash"));

      // 5) terminateSwarmMember invokes wakeTarget for coordinator on requested/confirmed, skips on already_killed
      const termSeen: SwarmWakeTargetContext[] = [];
      const termReq = await terminateSwarmMember({
        brainDir,
        conversationId: COORD_CONV,
        memberName: "worker-1",
        reason: "stuck",
        wakeTarget: (ctx) => {
          termSeen.push(ctx);
          return { status: "board_only_unwoken", detail: "native_cli_stdin_queued_until_result" };
        },
      });
      assert.equal(termReq.ok, true);
      if (termReq.ok) {
        assert.equal(termReq.status, "requested");
        assert.equal(termReq.wakeDelivery, "board_only_unwoken");
        assert.equal(termReq.wakeDetail, "native_cli_stdin_queued_until_result");
      }
      assert.equal(termSeen.length, 1);
      assert.equal(termSeen[0]?.target, "coordinator");
      assert.equal(termSeen[0]?.controlKind, "terminate");
      assert.equal(termSeen[0]?.targetConversationId, COORD_CONV);

      const termThrow = await terminateSwarmMember({
        brainDir,
        conversationId: COORD_CONV,
        memberName: "worker-1",
        reason: "wake throws",
        wakeTarget: () => {
          throw new Error("kill_wake_failed");
        },
      });
      assert.equal(termThrow.ok, true);
      if (termThrow.ok) {
        assert.equal(termThrow.wakeDelivery, "board_only_unwoken");
        assert.match(termThrow.wakeDetail ?? "", /^wake_handler_error:kill_wake_failed/);
      }

      const deadTerm = await terminateSwarmMember({
        brainDir,
        conversationId: COORD_CONV,
        memberName: "dead-worker",
        wakeTarget: () => {
          throw new Error("must not run for already_killed");
        },
      });
      assert.equal(deadTerm.ok, true);
      if (deadTerm.ok) {
        assert.equal(deadTerm.status, "already_killed");
        assert.equal("wakeDelivery" in deadTerm, false);
      }
    } finally {
      rmSync(brainDir, { recursive: true, force: true });
    }
  });

  it("handleSwarmCommandRoute threads ResolvedSessionSwarmTarget.wakeTarget into steer, terminate, and playbook kickoff", async () => {
    const brainDir = mkdtempSync(path.join(tmpdir(), "oc-swarm-route-wake-"));
    try {
      setupSwarmFixture(brainDir);
      const calls: SwarmWakeTargetContext[] = [];
      const deps = {
        authenticate: async () => ({ id: "user-a" }),
        resolveSessionSwarm: async () => ({
          brainDir,
          conversationId: COORD_CONV,
          wakeTarget: (ctx: SwarmWakeTargetContext) => {
            calls.push(ctx);
            return { status: "board_only_unwoken" as const, detail: `unwoken:${ctx.controlKind}:${ctx.target}` };
          },
        }),
      };

      const rSteer = makeRes();
      await handleSwarmCommandRoute(
        makeReq({
          method: "POST",
          url: "/api/sessions/sess-1/swarm/command",
          userId: "user-a",
          body: { action: "steer", target: "worker-1", message: "focus" },
        }),
        rSteer.res,
        deps,
      );
      assert.equal(rSteer.status(), 200);
      assert.equal((rSteer.json() as { wakeDelivery?: string }).wakeDelivery, "board_only_unwoken");
      assert.equal((rSteer.json() as { wakeDetail?: string }).wakeDetail, "unwoken:steer:worker-1");

      const rTerm = makeRes();
      await handleSwarmCommandRoute(
        makeReq({
          method: "POST",
          url: "/api/sessions/sess-1/swarm/command",
          userId: "user-a",
          body: { action: "terminate", memberName: "worker-1", reason: "looping" },
        }),
        rTerm.res,
        deps,
      );
      assert.equal(rTerm.status(), 200);
      assert.equal((rTerm.json() as { wakeDelivery?: string }).wakeDelivery, "board_only_unwoken");
      assert.equal((rTerm.json() as { wakeDetail?: string }).wakeDetail, "unwoken:terminate:coordinator");

      const rPlaybook = makeRes();
      await handleSwarmCommandRoute(
        makeReq({
          method: "POST",
          url: "/api/sessions/sess-1/swarm/command",
          userId: "user-a",
          body: { action: "playbook", templateId: "parallel-impl-verify", task: "deliver fix", postKickoff: true },
        }),
        rPlaybook.res,
        deps,
      );
      assert.equal(rPlaybook.status(), 200);
      const pbJson = rPlaybook.json() as { kickoff?: { wakeDelivery?: string; wakeDetail?: string } };
      assert.equal(pbJson.kickoff?.wakeDelivery, "board_only_unwoken");
      assert.equal(pbJson.kickoff?.wakeDetail, "unwoken:steer:all");
      assert.deepEqual(
        calls.map((c) => `${c.controlKind}:${c.target}`),
        ["steer:worker-1", "terminate:coordinator", "steer:all"],
      );
    } finally {
      rmSync(brainDir, { recursive: true, force: true });
    }
  });

  it("P1-5: steer starting with Markdown code fence puts @target on its own line so fenced @all never broadcasts to bystanders", async () => {
    const agyRoot = mkdtempSync(path.join(tmpdir(), "oc-swarm-p1-5-"));
    const wsDir = mkdtempSync(path.join(tmpdir(), "oc-swarm-p1-5-ws-"));
    const { RemoteSwarmRuntime } = await import("../remoteSwarmRuntime.js");
    const rt = new RemoteSwarmRuntime({ rootBase: agyRoot });
    const runCalls: string[] = [];
    rt.setExecutor({
      runWorkerTurn: async (input) => {
        runCalls.push(input.workerName);
        return { text: "ok" };
      },
      releaseWorkerSession: async () => ({ released: true, state: "released" }),
    });
    const sessionKey = "agent:main:webchat:dm:p1-5-fence";
    try {
      rt.registerSession({
        sessionKey,
        model: "antigravity-gemini-4-neon-remote",
        workspaceCwd: wsDir,
      });
      await rt.handleToolCall({
        sessionKey,
        callerMember: "coordinator",
        tool: "swarm",
        args: { action: "add", name: "worker-a", brief: "work a" },
      });
      await rt.handleToolCall({
        sessionKey,
        callerMember: "coordinator",
        tool: "swarm",
        args: { action: "add", name: "bystander", brief: "idle" },
      });
      // Wait for initial add-brief turns to finish before parking bystander
      for (let i = 0; i < 40 && runCalls.length < 2; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      const boardState = (await rt.handleToolCall({
        sessionKey,
        callerMember: "coordinator",
        tool: "read_board",
        args: { limit: 20 },
      })) as { head_seq?: number };
      const headBefore = boardState.head_seq ?? 2;
      const loc = rt.getActiveSwarmLocation(sessionKey)!;
      const workerABefore = runCalls.filter((n) => n === "worker-a").length;
      const bystanderBefore = runCalls.filter((n) => n === "bystander").length;

      // Park bystander waiting only for its own mentions
      const bystanderWait = rt.handleToolCall({
        sessionKey,
        callerMember: "bystander",
        tool: "swarm_wait",
        args: { since: headBefore, mentions_only: true, timeout_ms: 5_000 },
      });
      await new Promise((r) => setTimeout(r, 30));

      const fencedRes = await injectSwarmDirective({
        brainDir: loc.brainDir,
        conversationId: loc.swarmId,
        target: "worker-a",
        message: "```sh\necho @all\n```",
        wakeTarget: (ctx) => {
          const out = rt.onExternalBoardWrite(sessionKey, { seq: ctx.seq, target: ctx.target });
          return out.woke ? { status: "woken" } : { status: "board_only_unwoken" };
        },
      });
      assert.equal(fencedRes.ok, true);
      if (fencedRes.ok) {
        assert.equal(fencedRes.text, "@worker-a\n```sh\necho @all\n```");
        assert.deepEqual(fencedRes.mentions, ["worker-a"], "fenced @all must NOT leak into mentions");
        assert.equal(fencedRes.wakeDelivery, "woken");
      }

      const tildeRes = await injectSwarmDirective({
        brainDir: loc.brainDir,
        conversationId: loc.swarmId,
        target: "worker-a",
        message: "~~~bash\necho @all\n~~~",
      });
      assert.equal(tildeRes.ok, true);
      if (tildeRes.ok) {
        assert.equal(tildeRes.text, "@worker-a\n~~~bash\necho @all\n~~~");
        assert.deepEqual(tildeRes.mentions, ["worker-a"]);
      }

      const raceResult = await Promise.race([
        bystanderWait.then((res) => ({ kind: "resolved" as const, res })),
        new Promise<{ kind: "still_parked" }>((r) => setTimeout(() => r({ kind: "still_parked" }), 120)),
      ]);
      assert.equal(raceResult.kind, "still_parked", "bystander waiting mentions_only must NOT be woken by fenced @all");
      assert.ok(
        runCalls.filter((n) => n === "worker-a").length > workerABefore,
        "targeted worker-a should still be woken by the fenced steer",
      );
      assert.equal(
        runCalls.filter((n) => n === "bystander").length,
        bystanderBefore,
        "bystander must NOT execute a new turn from fenced @all",
      );
    } finally {
      await rt.shutdownAll();
      rmSync(agyRoot, { recursive: true, force: true });
      rmSync(wsDir, { recursive: true, force: true });
    }
  });
});

describe("OCV5-945: fork:\"coordinator\" ghost swarm directory filtering & discovery", () => {
  it("skips newer forked worker ghost directories and coordinator-less stubs, returning the real parent coordinator swarm", async () => {
    const brainDir = mkdtempSync(path.join(tmpdir(), "oc-swarm-ghost-disc-"));
    const WORKER_GHOST_CONV = "22222222-2222-4222-8222-222222222222";
    const HELPER_GHOST_CONV = "33333333-3333-4333-8333-333333333333";
    const ORPHAN_STUB_CONV = "44444444-4444-4444-8444-444444444444";
    try {
      const parentSwarmDir = setupSwarmFixture(brainDir);

      // Simulate AGY CLI `fork:"coordinator"` cloning swarm state into worker-1 with newer mtime & rewritten swarm_id
      const workerGhostDir = path.join(brainDir, WORKER_GHOST_CONV, ".system_generated", "swarm");
      mkdirSync(workerGhostDir, { recursive: true });
      await new Promise((r) => setTimeout(r, 25));
      writeFileSync(
        path.join(workerGhostDir, "members.json"),
        JSON.stringify({
          swarm_id: WORKER_GHOST_CONV,
          title: "Cloned Ghost",
          members: {
            coordinator: { conversation_id: COORD_CONV, role: "coordinator", killed: false },
            "helper-1": { conversation_id: HELPER_GHOST_CONV, role: "worker", killed: false },
          },
        }),
      );
      writeFileSync(
        path.join(workerGhostDir, "board.jsonl"),
        `${JSON.stringify({ seq: 1, agent: "coordinator", channel: "main", text: "cloned" })}\n`,
      );

      // Even if a forked worker ghost lacked coordinator.conversation_id mismatch, parent's members.json still marks it as child worker
      const helperGhostDir = path.join(brainDir, HELPER_GHOST_CONV, ".system_generated", "swarm");
      mkdirSync(helperGhostDir, { recursive: true });
      await new Promise((r) => setTimeout(r, 25));
      writeFileSync(
        path.join(helperGhostDir, "members.json"),
        JSON.stringify({
          swarm_id: HELPER_GHOST_CONV,
          title: "Helper Ghost",
          members: {
            coordinator: { role: "coordinator", killed: false },
          },
        }),
      );
      // Register helper-1 in parent roster as well to test multi-worker child filtering
      const parentRoster = JSON.parse(readFileSync(path.join(parentSwarmDir, "members.json"), "utf8")) as {
        title: string;
        members: Record<string, unknown>;
      };
      parentRoster.members["helper-1"] = { conversation_id: HELPER_GHOST_CONV, role: "worker", killed: false };
      writeFileSync(path.join(parentSwarmDir, "members.json"), JSON.stringify(parentRoster, null, 2));

      // Orphan stub without coordinator structure (even newer mtime)
      const orphanDir = path.join(brainDir, ORPHAN_STUB_CONV, ".system_generated", "swarm");
      mkdirSync(orphanDir, { recursive: true });
      await new Promise((r) => setTimeout(r, 25));
      writeFileSync(path.join(orphanDir, "members.json"), JSON.stringify({ swarm_id: ORPHAN_STUB_CONV, members: {} }));

      assert.equal(await isForkedWorkerGhostSwarm(brainDir, WORKER_GHOST_CONV), true);
      assert.equal(await isForkedWorkerGhostSwarm(brainDir, HELPER_GHOST_CONV), true);
      assert.equal(await isForkedWorkerGhostSwarm(brainDir, COORD_CONV), false);

      const validList = await listValidSwarmDirectories(brainDir);
      assert.deepEqual(validList.map((d) => d.conversationId), [COORD_CONV]);

      const latest = await discoverLatestSwarmDirectory(brainDir);
      assert.ok(latest);
      assert.equal(latest.conversationId, COORD_CONV);
      assert.equal(await resolveCoordinatorSwarmIdInBrain(brainDir, WORKER_GHOST_CONV), COORD_CONV);

      // Direct injectSwarmDirective onto ghost dir fails closed with SWARM_NOT_FOUND
      const ghostSteer = await injectSwarmDirective({
        brainDir,
        conversationId: WORKER_GHOST_CONV,
        target: "coordinator",
        message: "do not write to ghost",
      });
      assert.equal(ghostSteer.ok, false);
      if (!ghostSteer.ok) assert.equal(ghostSteer.code, "SWARM_NOT_FOUND");

      // handleSwarmCommandRoute redirects a hijacked forked worker conversationId back to parent COORD_CONV!
      const rRoute = makeRes();
      await handleSwarmCommandRoute(
        makeReq({
          method: "POST",
          url: "/api/sessions/sess-ghost/swarm/command",
          userId: "user-a",
          body: { action: "steer", target: "worker-1", message: "routed to real parent board" },
        }),
        rRoute.res,
        {
          authenticate: async () => ({ id: "user-a" }),
          resolveSessionSwarm: async () => ({ brainDir, conversationId: WORKER_GHOST_CONV }),
        },
      );
      assert.equal(rRoute.status(), 200);
      assert.ok(readFileSync(path.join(parentSwarmDir, "board.jsonl"), "utf8").includes("routed to real parent board"));
    } finally {
      rmSync(brainDir, { recursive: true, force: true });
    }
  });
});
