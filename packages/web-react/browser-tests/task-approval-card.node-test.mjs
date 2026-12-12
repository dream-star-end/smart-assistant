import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveBrowserExecutable } from "../../../scripts/lib/resolve-browser.mjs";
import { waitUntil } from "../../../scripts/lib/user-contract-browser.mjs";
import { WAIT_SESSION } from "./process-disclosure-story.mjs";
import { buildHarnessPage } from "./harness-page.mjs";
import { startPreviewServer } from "./process-disclosure-app-server.mjs";

const { chromium } = createRequire(import.meta.url)("playwright-core");

test("approval card: authorize start, reject with reason and recover from forbidden", { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-task-approval-card-"));
  let preview;
  let browser;
  try {
    await buildHarnessPage({ harness: "goal-start-harness.tsx", assetDir: dir });
    preview = await startPreviewServer(dir, {
      async playTurn(send, store, sessionId, clientMessageId, text, nextSeq) {
        send({
          type: "outbound.message", channel: "webchat", sessionKey: `agent:main:webchat:dm:${sessionId}`,
          peer: { kind: "dm", id: sessionId }, clientMessageId, frameSeq: nextSeq(sessionId),
          ts: Date.now(), isFinal: true, blocks: [{ kind: "text", text: "收到确认", messageId: "ack-" + clientMessageId }],
        });
      },
    });
    browser = await chromium.launch({
      executablePath: resolveBrowserExecutable(),
      headless: true,
      args: ["--no-sandbox"],
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    // Use the preview's persisted present_task_approval tool row without unrelated permission prompts.
    const history = preview.store.wait.filter((row) => ["u-att", "approval-att", "answer-att"].includes(row.id));
    const start = { id: "t1", identifier: "OCV5-264", title: "启动库存核对", status: "backlog", version: 3 };
    const review = { id: "t2", identifier: "OCV5-265", title: "验收库存核对", status: "waiting_human", version: 7 };
    preview.store.wait = history;
    preview.store.board = history.map((row) => row.role === "tool"
      ? { ...row, inputJson: { id: start.identifier } } : row);
    preview.store.older = [];
    const calls = [];
    let deny = true;
    await page.route("**/api/board/tickets/**", (route) => {
      const req = route.request();
      const [, , , , identifier, action] = new URL(req.url()).pathname.split("/");
      const ticket = [start, review].find((item) => item.identifier === identifier);
      if (!ticket) return route.fulfill({ status: 404 });
      if (req.method() === "GET" && !action) return route.fulfill({ json: { ticket } });
      calls.push([req.method(), identifier, action, req.postDataJSON(), req.headers().authorization]);
      if (action === "reject" && deny) {
        deny = false;
        return route.fulfill({ status: 403, json: { error: { code: "forbidden", message: "Forbidden" } } });
      }
      ticket.status = "ready";
      ticket.version++;
      return route.fulfill({ json: { ok: true, ticket } });
    });

    const button = (name) => page.getByRole("button", { name, exact: true });
    const receipt = page.getByTestId("task-approval-compact-receipt");
    await page.goto(preview.url);
    await page.getByText("任务待你确认", { exact: true }).waitFor();
    await page.getByText(start.title, { exact: true }).waitFor();
    assert.equal(await button("打回").count(), 0);
    await button("批准开工").click();
    await receipt.getByText("已通过", { exact: true }).waitFor();
    assert.match(await receipt.innerText(), /OCV5-264/);
    assert.equal(await button("批准开工").count(), 0);
    await waitUntil(() => preview.stats.inboundMessages.length === 1, 5000, "missing approval continuation");
    assert.equal(preview.stats.inboundMessages[0].content.text, "已批准开工 OCV5-264");

    await page.goto(new URL(`/s/${WAIT_SESSION}`, preview.url).href);
    await page.getByText(review.title, { exact: true }).waitFor();
    await button("通过").waitFor();
    await button("打回").click();
    const reason = page.getByPlaceholder("打回理由（必填）");
    await reason.fill("   ");
    const reject = button("确认打回");
    assert.ok(await reject.isDisabled());
    assert.equal(calls.length, 1);
    await reason.fill("  缺少南仓明细  ");
    await reject.click();
    const failure = page.getByText("当前身份无权执行此操作", { exact: true });
    await failure.waitFor();
    assert.equal(await receipt.count(), 0);
    assert.equal(preview.stats.inboundMessages.length, 1, "failure must not send a chat confirmation");
    assert.equal(await reason.inputValue(), "  缺少南仓明细  ");
    await reject.click();
    await receipt.getByText("已退回", { exact: true }).waitFor();
    assert.match(await receipt.innerText(), /OCV5-265/);
    assert.equal(await failure.count(), 0);
    assert.equal(await reject.count(), 0);
    await waitUntil(() => preview.stats.inboundMessages.length === 2, 5000, "missing rejection continuation");
    assert.equal(preview.stats.inboundMessages[1].content.text, "已打回 OCV5-265：缺少南仓明细");
    const rejection = ["POST", "OCV5-265", "reject",
      { expectedVersion: 7, reason: "缺少南仓明细", targetStageId: null }, "Bearer test-token"];
    assert.deepEqual(calls, [
      ["POST", "OCV5-264", "approve", { expectedVersion: 3, close: false }, "Bearer test-token"],
      rejection, rejection,
    ]);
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
