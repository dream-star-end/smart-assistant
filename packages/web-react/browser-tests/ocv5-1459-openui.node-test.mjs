// OCV5-1459: real composer → WebSocket → ChatSocket → App → Markdown → OpenUI.
// Only the server's answer is a fixture. The browser controls when the next delta may arrive.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveBrowserExecutable } from "../../../scripts/lib/resolve-browser.mjs";
import { buildHarnessPage } from "./harness-page.mjs";
import { startPreviewServer } from "./process-disclosure-app-server.mjs";

const { chromium } = createRequire(import.meta.url)("playwright-core");
const cached = "/usr/local/share/ms-playwright/chromium-1226/chrome-linux64/chrome";
if (!process.env.OC_E2E_BROWSER && existsSync(cached)) process.env.OC_E2E_BROWSER = cached;

const head = [
  "按人数试算，单价不变。",
  "",
  "```openui",
  "root = Col([title, slide, summary, graph])",
  "$qty = 3",
  'slide = Slider($qty, "人数", 1, 10, 1, "人")',
  'summary = Metric("合计", $qty * 120, "元")',
  "",
].join("\n");
// OCV5-1463: a late title is inserted *before* an already edited control.
const bars = 'title = Title("出行预算")\ngraph = Bars("分项", ["车票", "住宿"], [$qty * 20, $qty * 100], "元")\n';
const tail = '```\n\n```ui\n{"type":"callout","tone":"tip","body":"旧卡片仍可用"}\n```';

async function session(dir, browser, theme) {
  let reveal, complete;
  const preview = await startPreviewServer(dir, {
    async playTurn(send, store, id, clientMessageId, text, nextSeq) {
      const messageId = "budget-" + clientMessageId;
      const emit = (delta) => send({
        type: "outbound.message", channel: "webchat", sessionKey: `agent:main:webchat:dm:${id}`,
        peer: { kind: "dm", id }, clientMessageId, frameSeq: nextSeq(id), ts: Date.now(),
        isFinal: !delta, blocks: delta ? [{ kind: "text", messageId, text: delta }] : [],
      });
      emit(head);
      await new Promise((resolve) => { reveal = resolve; });
      emit(bars);
      await new Promise((resolve) => { complete = resolve; });
      emit(tail);
      // REST reconciliation after the terminal frame must see the same message and owner.
      const seq = store.board.at(-1)._seq + 1;
      const row = (id, n) => ({
        id, ts: Date.now(), _source: "server", _seq: n, _orderSeq: n,
        _timelineRecord: true, _timelineUnitKey: `unit:${n}:${id}`,
      });
      store.board.push(
        { ...row(clientMessageId, seq), role: "user", text, status: "replied" },
        { ...row(messageId, seq + 1), role: "assistant", text: head + bars + tail,
          _clientMessageId: clientMessageId, _turnOwnerId: clientMessageId },
      );
      store.clocks[id].updatedAt = Date.now();
      store.revision++;
      emit("");
    },
  });
  let context;
  try {
    preview.store.board = preview.store.board.slice(-2);
    preview.store.older = [];
    context = await browser.newContext({
      viewport: { width: 360, height: 844 }, isMobile: true, hasTouch: true, colorScheme: theme,
    });
    await context.addInitScript((value) => localStorage.setItem("oc_theme", value), theme);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.setDefaultTimeout(15_000);
    await page.goto(preview.url);
    await page.getByText("数字还在吗？", { exact: true }).waitFor();
    await page.getByPlaceholder(/对话/).fill("帮我算一个出行预算");
    await page.getByRole("button", { name: "发送", exact: true }).tap();
    const stop = page.getByRole("button", { name: "停止", exact: true });
    const answer = page.getByTestId("assistant-row").filter({ hasText: "按人数试算" });
    const ui = answer.locator(".oc-oui");
    const slider = ui.locator('input[type="range"]');
    const chart = ui.locator("figure").filter({ hasText: "分项" });
    await stop.waitFor();
    await ui.getByText("360元", { exact: true }).waitFor();
    assert.equal(await slider.inputValue(), "3");
    assert.equal(await chart.count(), 0, "the chart has not been sent yet");
    await slider.press("ArrowRight");
    await ui.getByText("480元", { exact: true }).waitFor();
    assert.equal(await ui.getByText("出行预算", { exact: true }).count(), 0);
    const original = await slider.elementHandle();
    assert.ok(await original.evaluate((el) => el === document.activeElement));

    const checkFour = async () => {
      await chart.getByText("住宿", { exact: true }).waitFor();
      assert.equal(await slider.inputValue(), "4", "an appended delta must not reset user state");
      assert.equal(await ui.getByText("480元", { exact: true }).isVisible(), true);
      assert.deepEqual(await chart.locator(".oc-oui-v-num").allInnerTexts(), ["80元", "400元"]);
    };
    reveal();
    await checkFour();
    await ui.getByText("出行预算", { exact: true }).waitFor();
    assert.ok(await original.evaluate((el) => el.isConnected && el === document.activeElement),
      "inserting a title must not replace or blur the slider");
    await original.dispose();
    assert.equal(await stop.isVisible(), true, "the new chart reacts before the fence is closed");
    complete();
    await stop.waitFor({ state: "hidden" });
    await answer.locator('[data-iui="callout"]').getByText("旧卡片仍可用").waitFor();
    await checkFour();
    assert.doesNotMatch(await answer.innerText(), /root = Col|\$qty|\x60{3}openui/);
    await slider.press("ArrowRight");
    await ui.getByText("600元", { exact: true }).waitFor();
    await chart.getByText("500元", { exact: true }).waitFor();
    assert.equal(preview.stats.inboundMessages.length, 1, "slider changes are local");

    const geometry = await ui.evaluate((el) => {
      const doc = document.documentElement;
      const rect = el.getBoundingClientRect();
      return {
        dark: doc.classList.contains("dark"), viewport: doc.clientWidth,
        overflow: Math.max(doc.scrollWidth - doc.clientWidth, el.scrollWidth - el.clientWidth,
          -rect.left, rect.right - doc.clientWidth),
        fills: [...el.querySelectorAll(".oc-oui-v-rail > span")].map((bar) => bar.getBoundingClientRect().width),
      };
    });
    assert.equal(geometry.dark, theme === "dark");
    assert.equal(geometry.viewport, 360);
    assert.ok(geometry.overflow <= 1, JSON.stringify(geometry));
    const [ticket, hotel] = geometry.fills;
    assert.ok(ticket > 0 && Math.abs(ticket * 5 - hotel) < 1, JSON.stringify(geometry));
    assert.deepEqual(errors, []);
    if (process.env.OC_OPENUI_SHOTS) {
      await answer.screenshot({ path: join(process.env.OC_OPENUI_SHOTS, `openui-${theme}.png`) });
    }
    await ui.getByRole("button", { name: "恢复默认值" }).tap();
    await ui.getByText("360元", { exact: true }).waitFor();
    assert.equal(await slider.inputValue(), "3");
    assert.deepEqual(await chart.locator(".oc-oui-v-num").allInnerTexts(), ["60元", "300元"]);
    assert.equal(preview.stats.inboundMessages.length, 1, "restore does not send a second turn");
  } finally {
    await context?.close();
    for (const ws of preview.wss.clients) ws.terminate();
    await new Promise((done) => preview.wss.close(done));
    await new Promise((done) => preview.server.close(done));
  }
}

test("OCV5-1459: edit before graph, preserve on final and coexist with ui", { timeout: 150_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ocv5-openui-"));
  let browser;
  try {
    // harness-page builds Tailwind, but otherwise discards CSS imported by lazy components.
    await buildHarnessPage({
      harness: "process-disclosure-app-harness.tsx",
      assetDir: dir,
      plugins: [{
        name: "answer-styles",
        setup(api) {
          api.onLoad({ filter: /[\\/](?:styles[\\/]prose|components[\\/]iui[\\/].+)\.css$/ }, ({ path }) => ({
            contents: readFileSync(path, "utf8"), loader: "css",
          }));
        },
      }],
    });
    appendFileSync(join(dir, "styles.css"), readFileSync(join(dir, "app.css")));
    browser = await chromium.launch({ executablePath: resolveBrowserExecutable(), headless: true, args: ["--no-sandbox"] });
    for (const theme of ["light", "dark"]) {
      await t.test(`360px · ${theme}`, () => session(dir, browser, theme));
    }
  } finally {
    await browser?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
