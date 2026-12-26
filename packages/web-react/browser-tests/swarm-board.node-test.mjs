import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveBrowserExecutable } from "../../../scripts/lib/resolve-browser.mjs";
import { clickSend, waitUntil } from "../../../scripts/lib/user-contract-browser.mjs";
import { BOARD_SESSION } from "./process-disclosure-story.mjs";
import { buildHarnessPage } from "./harness-page.mjs";
import { startPreviewServer } from "./process-disclosure-app-server.mjs";

const { chromium } = createRequire(import.meta.url)("playwright-core");

const snapshot = {
  swarmId: "import-check", title: "导入流程巡检", boardMode: "swarm", phase: "running",
  revision: 1, startedAt: Date.now() - 5000, updatedAt: Date.now(),
  members: [
    { name: "parser", role: "worker", status: "working", activity: "运行命令 · vitest", stepCount: 3, unreadCount: 15 },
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
    const seat = card.getByTestId("swarm-member-grid").getByRole("button", { name: /parser/ });
    assert.match(await seat.innerText(), /15 条未读/);
    assert.equal(await seat.locator("code").innerText(), "vitest");
    for (const width of [375, 1440]) {
      await page.setViewportSize({ width, height: 960 });
      assert.equal(await card.evaluate((el) => el.scrollWidth <= el.clientWidth), true, `card fits at ${width}px`);
      assert.equal(await seat.evaluate((el) => getComputedStyle(el).borderTopWidth), "0px");
      assert.equal(await seat.evaluate((el) => el.scrollWidth <= el.clientWidth), true, `row fits at ${width}px`);
    }
    const timing = card.getByTestId("swarm-inline-telemetry-toggle");
    const memberClock = seat.getByTestId("swarm-member-live-elapsed-parser");
    assert.equal(await memberClock.count(), 0);
    await timing.click();
    assert.match(await memberClock.innerText(), /成员计时/);
    await timing.click();
    assert.equal(await memberClock.count(), 0);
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

test("swarm: the picker restores cross-family opt-in per session and sends the restored choice", { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-swarm-family-"));
  let preview;
  let browser;
  try {
    await buildHarnessPage({ harness: "goal-start-harness.tsx", assetDir: dir });
    const model = "antigravity-gemini-4-neon";
    preview = await startPreviewServer(dir, {
      sessionModel: { id: model, display_name: "Gemini 4 Neon", engine: "antigravity" },
      async playTurn() {},
    });
    preview.store.older = [];
    browser = await chromium.launch({ executablePath: resolveBrowserExecutable(), headless: true, args: ["--no-sandbox"] });
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    page.setDefaultTimeout(10_000);
    await page.route(url => url.pathname === "/api/collaboration-config", route => route.fulfill({ json: {
      rev: 1, defaultMode: "swarm", defaultAdvisorModel: null, advisorModels: [],
      session: { mode: "swarm", advisorModel: null, configVersion: "v1:swarm:",
        source: route.request().url().includes("sessionId=") ? "session" : "default" },
    } }));
    const toggle = page.getByRole("switch", { name: "多模型深度协作" });
    const open = async (expected) => {
      await page.getByRole("button", { name: "选择对话模型" }).click();
      await toggle.waitFor();
      assert.equal(await toggle.isChecked(), expected);
    };
    const close = async () => {
      await page.getByTestId("model-picker-done").click();
      await toggle.waitFor({ state: "hidden" });
    };
    await page.goto(preview.url);
    await open(false);
    await toggle.click();
    await close();
    await open(true);
    await close();
    await page.reload();
    await open(true);
    await close();
    await page.getByLabel("消息输入框", { exact: true }).fill("验证蜂群设置");
    await clickSend(page);
    const frame = await waitUntil(() => preview.stats.inboundMessages.at(-1), 10_000, "No swarm frame")
      .catch(async error => {
        console.error("send failed:", (await page.locator("body").innerText()).slice(-750));
        throw error;
      });
    assert.equal(frame.peer.id, BOARD_SESSION);
    assert.equal(frame.content.text, "验证蜂群设置");
    assert.equal(frame.collabMode, "swarm");
    assert.equal(frame.swarmAllowCrossFamily, true);

    const sendNewChat = async (expected, text) => {
      await page.getByRole("button", { name: "新建会话", exact: true }).click();
      await open(expected);
      await close();
      await page.getByLabel("消息输入框", { exact: true }).fill(text);
      await clickSend(page);
      const sent = await waitUntil(() => preview.stats.inboundMessages.find(m => m.content.text === text),
        10_000, "Missing first message of new chat");
      assert.notEqual(sent.peer.id, BOARD_SESSION);
      assert.equal(sent.collabMode, "swarm");
      assert.equal(sent.swarmAllowCrossFamily, expected ? true : undefined);
      await page.waitForURL(`**/s/${sent.peer.id}`);
      await open(expected);
      return sent.peer.id;
    };
    const second = await sendNewChat(true, "继承开启");
    await toggle.click();
    await close();
    const third = await sendNewChat(false, "继承关闭");
    assert.notEqual(second, third);
    await close();
    // The two new chats must not rewrite the original session's opt-in.
    await page.goto(preview.url);
    await open(true);
    await toggle.click();
    await close();
    await page.reload();
    await open(false);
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
