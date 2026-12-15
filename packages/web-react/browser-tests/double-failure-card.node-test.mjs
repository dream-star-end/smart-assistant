import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { build as viteBuild } from "vite";
import { startPreviewServer } from "./process-disclosure-app-server.mjs";
import { BOARD_SESSION } from "./process-disclosure-story.mjs";
import { createSourceMutationPlugin, MODULE_FAMILIES } from "./helpers/sourceBundle.mjs";
import { resolveBrowserExecutable } from "../../../scripts/lib/resolve-browser.mjs";

// INC-20261006-DOUBLE-FAILURE-CARD in the real App: one turn that never started
// carries the verified unbilled status record and an assistant error row. The
// page must show one failure card with one Continue button. OC_DOUBLE_CARD_RED=1
// removes only the superseded-error clause from MessageList and reproduces it.
const require = createRequire(import.meta.url);
const { build } = require("esbuild");
const { chromium } = require("playwright-core");
const here = dirname(fileURLToPath(import.meta.url));
const red = process.env.OC_DOUBLE_CARD_RED === "1";
let transformCount = 0;

async function until(label, fn, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await new Promise((done) => setTimeout(done, 30)); }
  throw new Error(`${label}: timed out`);
}

test("INC-20261006-DOUBLE-FAILURE-CARD: real App shows one failure card and one Continue button", { timeout: 180000 }, async (t) => {
  const assetDir = mkdtempSync(join(tmpdir(), "oc-double-card-browser-"));
  t.after(() => rmSync(assetDir, { recursive: true, force: true }));
  await build({
    entryPoints: [join(here, "process-disclosure-app-harness.tsx")], bundle: true,
    splitting: true, format: "esm", outdir: assetDir, entryNames: "app", chunkNames: "chunks/[name]-[hash]", jsx: "automatic",
    loader: { ".css": "empty", ".svg": "dataurl", ".png": "dataurl", ".jpg": "dataurl", ".webp": "dataurl" },
    alias: { "node:crypto": join(here, "stubs/node-crypto.js") },
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env": '{"MODE":"production","PROD":true,"DEV":false}' },
    plugins: red
      ? [
          createSourceMutationPlugin({
            name: "remove-only-superseded-error-clause",
            ...MODULE_FAMILIES.messageRenderer(),
            onTransform: () => {
              transformCount += 1;
            },
            mutations: [
              {
                label: "isErrorCardSupersededByTurnStatus guard",
                needle: /!isErrorCardSupersededByTurnStatus\(\s*[A-Za-z_$][\w$]*\s*,\s*[A-Za-z_$][\w$]*\s*\)/,
                replace: "true",
                exactCount: 1,
              },
            ],
          }),
        ]
      : [], logLevel: "warning",
  });
  assert.equal(transformCount, red ? 1 : 0);
  const cssDir = join(assetDir, "css-build"); mkdirSync(cssDir);
  await viteBuild({ root: join(here, ".."), configFile: false, logLevel: "silent", plugins: [tailwindcss()], build: { outDir: cssDir, copyPublicDir: false, emptyOutDir: true, cssCodeSplit: false, rollupOptions: { input: join(here, "preview-styles.ts"), output: { assetFileNames: "styles[extname]" } } } });
  writeFileSync(join(assetDir, "styles.css"), readFileSync(join(cssDir, readdirSync(cssDir).find((n) => n.endsWith(".css")))));
  const preview = await startPreviewServer(assetDir);
  preview.wss.removeAllListeners("connection");
  let scenario;
  preview.wss.on("connection", (ws) => {
    const send = (frame) => ws.readyState === 1 && ws.send(JSON.stringify(frame));
    send({ type: "sys.relay_ready" });
    ws.on("message", (raw) => {
      const frame = JSON.parse(String(raw));
      if (frame.type === "ping") return send({ type: "pong", id: frame.id });
      if (frame.type === "inbound.hello") return send({ type: "sys.relay_ready" });
      if (frame.type !== "inbound.message") return;
      const id = frame.clientMessageId;
      const peer = { id: BOARD_SESSION, kind: "dm" };
      const sessionKey = `agent:main:webchat:dm:${BOARD_SESSION}`;
      scenario.sent.push(id);
      if (frame.content?.displayText === "继续" && !frame.content?.recovery) {
        scenario.manual.push(frame);
        const ts = Date.now();
        const peer = { id: BOARD_SESSION, kind: "dm" };
        preview.store.board.push({ id, role: "user", text: "继续", _modelText: frame.content.text,
          ts, status: "replied", _source: "server" },
          { id: `manual-answer-${id}`, role: "assistant", text: "DOUBLE_CARD_CONTINUED",
            ts: ts + 1, _source: "server", _clientMessageId: id });
        preview.store.revision += 1;
        send({ type: "outbound.ack", admitted: true, peer, clientMessageId: id });
        send({ type: "outbound.message", peer, sessionKey, clientMessageId: id,
          frameSeq: ++scenario.seq, blocks: [{ kind: "text", text: "DOUBLE_CARD_CONTINUED" }], isFinal: true });
        return;
      }
      const recovery = frame.content?.recovery;
      if (recovery?.automatic === true) scenario.attempts.push(recovery.attempt);
      send({ type: "outbound.ack", admitted: true, peer, clientMessageId: id });
      const ts = Date.now();
      // Match PG admission: append every user/dispatch-status/error, retaining
      // the original human goal and the exact recovery metadata from the frame.
      // The renderer must fold intermediate failures without deleting raw rows.
      preview.store.board.push(...structuredClone([
        { id, role: "user", text: frame.content.text, status: "error", ts, _source: "server",
          _routing: { model: "glm-5.2", effortLevel: "high", teamMode: false },
          ...(recovery ? {
            _recoveryOfClientMessageId: recovery.sourceClientMessageId,
            _recoveryMode: recovery.mode,
            _automaticRecovery: recovery.automatic,
            ...(recovery.automatic ? {
              _automaticRecoveryRootClientMessageId: recovery.rootClientMessageId,
              _automaticRecoveryAttempt: recovery.attempt,
              _automaticRecoveryMax: recovery.max,
            } : {}),
          } : {}) },
        { id: `turn-status:${id}`, role: "system", text: "", _turnStatusRecord: true, _dispatchTerminal: true, _errorCode: "dispatch_lost", ts: ts + 1, _source: "server", _clientMessageId: id },
        { id: `error-${id}`, role: "assistant", text: "", _errorCode: "ENGINE_ERROR", ts: ts + 2, _source: "server", _clientMessageId: id },
      ]));
      preview.store.revision += 1;
      send({ type: "outbound.error", peer, sessionKey, clientMessageId: id, frameSeq: ++scenario.seq, code: "ENGINE_ERROR", message: "Context exhausted", isFinal: true, ts: ts + 2 });
    });
  });
  let browser;
  try {
    browser = await chromium.launch({ executablePath: resolveBrowserExecutable(), headless: true, args: ["--no-sandbox"] });
    for (const width of [1280, 390]) await t.test(`${width} one failure card, one Continue`, async () => {
      scenario = { sent: [], seq: 0, attempts: [], manual: [] };
      preview.store.board = []; preview.store.older = []; preview.store.revision += 1;
      const context = await browser.newContext({ viewport: { width, height: 950 }, isMobile: width === 390, hasTouch: width === 390 });
      const page = await context.newPage(); const errors = [];
      page.on("pageerror", (e) => errors.push(e.message));
      try {
        await page.clock.install();
        await page.goto(preview.url);
        await page.getByPlaceholder(/对话/).fill("DOUBLE_CARD_REQUEST");
        await page.getByRole("button", { name: "发送", exact: true }).click();
        // Old relay (no master-v1): advance the real App clock for each scheduled attempt.
        // OCV5-355: losing the root on a server echo restarted this sequence at attempt 2.
        const attempts = [1, 2, 3, 4, 5];
        for (const attempt of attempts) {
          await page.locator("[data-retry-count]", { hasText: `${attempt}/5` }).waitFor();
          assert.equal(await page.getByText("消息未开始处理", { exact: true }).count(), 0, "no premature failure card");
          assert.equal(scenario.sent.length, attempt, "no immediate browser replay");
          await page.clock.fastForward(30_000);
          await until(`attempt ${attempt}`, () => scenario.attempts.length >= attempt);
        }
        await page.getByText("消息未开始处理", { exact: true }).waitFor();
        await page.getByRole("button", { name: "继续", exact: true }).waitFor();
        await page.clock.fastForward(31_000);
        await new Promise((done) => setTimeout(done, 1500));
        assert.deepEqual(scenario.attempts, attempts, "automatic retry lineage climbs 1..5 and stops");
        assert.equal(scenario.sent.length, 6, "the original send plus exactly five automatic retries");
        assert.equal(preview.store.board.length, 18, "all six raw user/status/error triplets survive server echoes");
        assert.equal(preview.store.board[0].id, scenario.sent[0], "the original human goal is retained");
        assert.equal(preview.store.board[0].text, "DOUBLE_CARD_REQUEST");
        const recoveredUsers = preview.store.board.filter((row) => row.role === "user" && row._automaticRecovery === true);
        assert.deepEqual(recoveredUsers.map((row) => row._automaticRecoveryAttempt), attempts);
        for (const row of recoveredUsers) {
          assert.ok(scenario.sent.includes(row._recoveryOfClientMessageId), "recovery source is a retained admitted user");
          assert.equal(row._automaticRecoveryRootClientMessageId, scenario.sent[0]);
          assert.equal(row._automaticRecoveryMax, 10, "legacy envelope discriminator stays readable");
          assert.ok(row._recoveryMode === "replay" || row._recoveryMode === "checkpoint");
        }
        const body = await page.locator("body").innerText();
        assert.equal(await page.getByText("消息未开始处理", { exact: true }).count(), 1, "the unbilled status card is shown once");
        assert.equal(await page.getByText("任务执行失败", { exact: true }).count(), 0, "the second red card of the same failure is not shown");
        assert.equal(await page.getByRole("button", { name: "继续", exact: true }).count(), 1, "exactly one Continue button");
        assert.equal(await page.getByRole("button", { name: /^(重试|重新尝试|重新发送)$/ }).count(), 0);
        assert.match(body, /已确认未计费/);
        const sourceRows = structuredClone(preview.store.board);
        const previousId = scenario.sent.at(-1);
        await page.getByRole("button", { name: "继续", exact: true }).click();
        await page.getByText("DOUBLE_CARD_CONTINUED", { exact: true }).first().waitFor();
        assert.equal(scenario.manual.length, 1);
        const continuation = scenario.manual[0];
        assert.equal(continuation.peer.id, BOARD_SESSION);
        assert.notEqual(continuation.clientMessageId, previousId);
        assert.notEqual(continuation.content.text, "DOUBLE_CARD_REQUEST");
        assert.match(continuation.content.text, /DOUBLE_CARD_REQUEST/);
        assert.match(continuation.content.text, /不要重新执行已经完成的步骤/);
        assert.equal(continuation.content.recovery, undefined, "explicit human continuation uses normal admission");
        assert.deepEqual(preview.store.board.slice(0, sourceRows.length), sourceRows, "failed task context remains intact");
        assert.equal(scenario.sent.length, 7);
        assert.deepEqual(scenario.attempts, attempts);
        assert.deepEqual(errors, []);
        console.log("DOUBLE_CARD_RECEIPT", JSON.stringify({ width, cards: 1, continueButtons: 1, red, transformCount }));
      } catch (error) {
        console.error("DOUBLE_CARD_DIAGNOSTIC", JSON.stringify({ scenario, alerts: await page.getByRole("alert").allInnerTexts(), body: (await page.locator("body").innerText()).slice(-1500), errors }));
        throw error;
      } finally { await context.close(); }
    });
  } finally {
    await browser?.close();
    for (const ws of preview.wss.clients) ws.terminate();
    await new Promise((done) => preview.wss.close(done));
    await new Promise((done) => preview.server.close(done));
  }
});
