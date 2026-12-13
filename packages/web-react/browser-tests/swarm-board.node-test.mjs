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
  swarmId: "import-check", title: "导入流程巡检", boardMode: "swarm", phase: "running",
  revision: 1, startedAt: Date.now() - 5000, updatedAt: Date.now(),
  members: [
    { name: "parser", role: "worker", status: "working", stepCount: 3, unreadCount: 0 },
    { name: "verifier", role: "verifier", status: "waiting", stepCount: 1, unreadCount: 1 },
  ],
  channels: [{ name: "main", memberCount: 2, postCount: 3 }],
  totalPosts: 3,
  posts: [
    { seq: 1, channel: "main", agent: "parser", text: "已定位空行解析问题", mentions: [] },
    { seq: 2, channel: "main", agent: "parser", text: "@verifier 请复核空行样本", mentions: ["verifier"] },
    { seq: 3, channel: "main", agent: "verifier", text: "边界样本回归通过", mentions: [] },
  ],
};

test("swarm: live member states, ordered board posts and roster filtering", { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-swarm-board-"));
  let preview;
  let browser;
  try {
    await buildHarnessPage({ harness: "goal-start-harness.tsx", assetDir: dir });
    preview = await startPreviewServer(dir, {
      async playTurn(send, store, sessionId, clientMessageId, text, nextSeq) {
        send({
          type: "outbound.message", channel: "webchat", sessionKey: `agent:main:webchat:dm:${sessionId}`,
          peer: { kind: "dm", id: sessionId }, clientMessageId, frameSeq: nextSeq(sessionId),
          ts: Date.now(), isFinal: false,
          blocks: [{ kind: "swarm_snapshot", blockId: "board-1", snapshot }],
        });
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
    await page.goto(preview.url);
    await page.getByLabel("消息输入框", { exact: true }).fill("协作检查导入流程");
    await clickSend(page);
    const card = page.getByTestId("swarm-inline-card");
    await card.getByTestId("swarm-member-grid").waitFor();
    assert.equal(preview.stats.inboundMessages[0].peer.id, BOARD_SESSION);
    assert.equal(await card.getByTestId("swarm-member-dot-parser").getAttribute("aria-label"), "运行中");
    const standby = card.getByTestId("swarm-standby-toggle");
    assert.equal(await standby.getAttribute("aria-expanded"), "false");
    await standby.click();
    assert.equal(await card.getByTestId("swarm-member-dot-verifier").getAttribute("aria-label"), "待命");

    await card.getByTestId("swarm-open-board-btn").click();
    const drawer = page.getByTestId("swarm-board-drawer");
    const feed = drawer.getByTestId("swarm-board-feed");
    const roster = drawer.getByTestId("swarm-roster-live-list");
    const parser = roster.getByRole("button", { name: /parser/ });
    const verifier = roster.getByRole("button", { name: /verifier/ });
    const checkPosts = async (seqs) => {
      const rows = feed.locator("[data-swarm-post-seq]");
      await rows.first().waitFor();
      assert.deepEqual(await rows.evaluateAll((els) => els.map((el) => Number(el.dataset.swarmPostSeq))), seqs);
      for (const seq of seqs) {
        const post = snapshot.posts[seq - 1];
        const row = feed.locator(`[data-swarm-post-seq="${seq}"]`);
        assert.ok((await row.innerText()).includes(post.text));
        assert.ok((await row.getByTestId(`swarm-post-member-author-${seq}`).innerText()).includes(post.agent));
      }
    };
    await checkPosts([1, 2, 3]);
    await parser.click();
    assert.equal(await parser.getAttribute("aria-pressed"), "true");
    await checkPosts([1, 2]);
    await verifier.click();
    assert.equal(await parser.getAttribute("aria-pressed"), "false");
    assert.equal(await verifier.getAttribute("aria-pressed"), "true");
    await checkPosts([2, 3]); // Includes the direct mention as well as the member's own post.
    await drawer.getByRole("button", { name: "重置筛选" }).click();
    await checkPosts([1, 2, 3]);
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
