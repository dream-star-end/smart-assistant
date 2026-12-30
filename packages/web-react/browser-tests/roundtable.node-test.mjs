import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveBrowserExecutable } from "../../../scripts/lib/resolve-browser.mjs";
import { clickSend } from "../../../scripts/lib/user-contract-browser.mjs";
import { BOARD_SESSION } from "./process-disclosure-story.mjs";
import { buildHarnessPage } from "./harness-page.mjs";
import { startPreviewServer } from "./process-disclosure-app-server.mjs";

const { chromium } = createRequire(import.meta.url)("playwright-core");

const snapshot = {
  swarmId: "review-42", title: "首期发布范围", boardMode: "roundtable", phase: "running",
  revision: 2, startedAt: Date.now() - 5000, updatedAt: Date.now(),
  members: [
    { name: "designer", displayName: "产品设计", role: "worker", status: "waiting", stepCount: 1, unreadCount: 0 },
    { name: "critic", displayName: "交付评审", role: "worker", status: "working", stepCount: 2, unreadCount: 0 },
  ],
  channels: [{ name: "main", memberCount: 2, postCount: 2 }],
  totalPosts: 2,
  posts: [
    { seq: 1, channel: "main", agent: "designer", text: "建议首期支持离线编辑", mentions: [], round: 1, cycle: 1, tag: "position" },
    { seq: 2, channel: "main", agent: "critic", text: "冲突合并还未验证", mentions: [], round: 2, cycle: 1, tag: "challenge" },
  ],
  roundtable: {
    roundtableId: "review-42", stage: "cross_exam", round: 2, cycle: 1, roundsPerCycle: 3,
    maxCycles: 3, blindOpeningRevealed: true,
    whiteboard: {
      topic: "首期发布范围", updatedAt: Date.now(), updatedByRound: 2,
      consensus: ["优先保证数据一致性"], conflicts: [], decisionsNeeded: ["首期是否可离线编辑"], nextFocus: [],
    },
  },
};

test("roundtable: role debate → chair concludes → live resolution and handoff", { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-roundtable-"));
  let preview;
  let browser;
  try {
    await buildHarnessPage({ harness: "goal-start-harness.tsx", assetDir: dir });
    let publish;
    const briefing = "我核对了离线缓存和冲突合并的边界，接下来请两位专家讨论。";
    preview = await startPreviewServer(dir, {
      async playTurn(send, store, sessionId, clientMessageId, text, nextSeq) {
        const emit = (blocks, isFinal = false) => send({
          type: "outbound.message", channel: "webchat", sessionKey: `agent:main:webchat:dm:${sessionId}`,
          peer: { kind: "dm", id: sessionId }, clientMessageId, frameSeq: nextSeq(sessionId),
          ts: Date.now(), isFinal, blocks,
        });
        publish = (board) => emit([
          { kind: "swarm_snapshot", blockId: "roundtable-1", snapshot: board },
          ...(board.phase === "completed"
            ? [{ kind: "text", text: board.roundtable.resolutionSummary, messageId: "resolution" }] : []),
        ], board.phase === "completed");
        emit([{ kind: "tool_use", blockId: "inspect", messageId: "inspect", toolName: "Read",
          partial: false, inputJson: { file_path: "offline.md" } }]);
        emit([{ kind: "tool_result", blockId: "read-result", toolUseBlockId: "inspect",
          toolName: "Read", isError: false, output: "ok" }]);
        // Rolling upgrade: an old gateway can still send a preselected roster during planning.
        publish({ ...snapshot, revision: 1, posts: [], totalPosts: 0,
          roundtable: { ...snapshot.roundtable, stage: "planning", round: 0, blindOpeningRevealed: false } });
        emit([{ kind: "text", text: briefing, messageId: "briefing" }]);
      },
    });
    preview.store.board = [];
    preview.store.older = [];
    browser = await chromium.launch({
      executablePath: resolveBrowserExecutable(),
      headless: true,
      args: ["--no-sandbox"],
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const commands = [];
    await page.route(`**/api/sessions/${BOARD_SESSION}/swarm/command`, (route) => {
      const req = route.request();
      commands.push([req.method(), req.postDataJSON()]);
      return route.fulfill({ json: {
        ok: true, action: "conclude", roundtableId: snapshot.swarmId, status: "concluding", accepted: true,
      } });
    });
    await page.goto(preview.url);
    await page.getByLabel("消息输入框", { exact: true }).fill("圆桌讨论首期发布范围");
    await clickSend(page);
    const card = page.getByTestId("swarm-inline-card");
    await page.getByTestId("process-disclosure").getByText(briefing).waitFor();
    assert.equal(await card.count(), 0);
    assert.equal(await page.getByTestId("pinned-swarm-dock").count(), 0);
    assert.equal(await page.getByTestId("composer-tray-swarm-board-btn").count(), 0);
    publish(snapshot);
    await card.getByTestId("roundtable-inline-stage-badge").filter({ hasText: "交锋辩论" }).waitFor();
    assert.equal(await card.getAttribute("data-board-mode"), "roundtable");
    for (const width of [375, 1440]) {
      await page.setViewportSize({ width, height: 960 });
      assert.ok(await card.evaluate((el) => el.scrollWidth <= el.clientWidth), `card fits at ${width}px`);
    }
    await card.getByTestId("swarm-open-board-btn").click();
    const drawer = page.getByTestId("swarm-board-drawer");
    const feed = drawer.getByTestId("roundtable-feed");
    for (const [seq, speaker, label] of [[1, "产品设计", "立论"], [2, "交付评审", "质疑"]]) {
      const post = feed.getByTestId(`roundtable-round-group-${seq}`).getByTestId(`roundtable-post-${seq}`);
      await post.getByText(snapshot.posts[seq - 1].text).waitFor();
      assert.ok((await post.innerText()).includes(speaker));
      assert.equal(await post.getByTestId(`roundtable-post-tag-${seq}`).innerText(), label);
    }
    await drawer.getByTestId("roundtable-wb-consensus").getByText("优先保证数据一致性").waitFor();
    const note = "首期只读，后续补编辑";
    const input = drawer.getByTestId("roundtable-command-input");
    const conclude = drawer.getByTestId("roundtable-conclude-btn");
    await input.fill(`  ${note}  `);
    await conclude.click();
    await page.getByText("已拍板，正在生成决议纪要…", { exact: true }).first().waitFor();
    assert.deepEqual(commands, [["POST", { action: "conclude", note }]]);
    assert.equal(await input.inputValue(), "");
    assert.ok(await conclude.isDisabled());
    assert.equal(await drawer.getByTestId("roundtable-handoff-bar").count(), 0);

    // HTTP acceptance alone is not a resolution. The next revision completes this same board.
    const resolutionSummary = "首期发布离线只读版，编辑功能推迟到下期。";
    publish({
      ...snapshot, revision: 3, phase: "completed", updatedAt: Date.now(),
      roundtable: { ...snapshot.roundtable, stage: "concluded", resolutionSummary,
        resolutionPath: "roundtable/resolution-review-42.md" },
    });
    await drawer.getByTestId("roundtable-stage-badge").filter({ hasText: "已决议" }).waitFor();
    await drawer.getByTestId("roundtable-wb-summary").getByText(resolutionSummary).waitFor();
    await drawer.getByTestId("roundtable-handoff-bar").waitFor();
    assert.equal(await conclude.count(), 0);
    await drawer.getByTestId("roundtable-handoff-solo-btn").click();
    await page.getByTestId("composer-roundtable-handoff-chip").waitFor();
    assert.match(await page.getByLabel("消息输入框", { exact: true }).inputValue(), /按单兵模式/);
    assert.equal(preview.stats.inboundMessages.length, 1, "handoff prepares a draft; it never sends on its own");
    await page.getByText(resolutionSummary, { exact: true }).waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    if (preview) {
      for (const ws of preview.wss.clients) ws.terminate();
      await new Promise((done) => preview.wss.close(done));
      await new Promise((done) => preview.server.close(done));
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
