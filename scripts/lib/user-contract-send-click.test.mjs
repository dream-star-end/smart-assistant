import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { launchJourneyBrowser } from "./journey-browser.mjs";
import { clickSend, waitUntil } from "./user-contract-browser.mjs";

// OCV5-431: the gate's 发送 click must not depend on Playwright's post-click navigation
// barrier. The real trigger of the 2026-10-15 hang was not reproduced (6 probe rounds, no
// navigation request during the click); `mode=hang` stands in for it: the click queues
// the message, then requests a navigation that never commits.
const PAGE = `<!doctype html><style>#cover{position:fixed;inset:0;background:transparent}</style>
<div id="root"><textarea></textarea><button aria-label="发送">发送</button></div><script>
const mode = new URLSearchParams(location.search).get("mode");
const ws = window.socket = new WebSocket("ws://" + location.host + "/ws");
const button = document.querySelector("button");
if (mode === "late") button.disabled = true;
if (mode === "cover") { const c = document.createElement("div"); c.id = "cover"; c.setAttribute("role", "dialog"); document.body.append(c); }
button.onclick = () => {
  ws.send(JSON.stringify({ type: "inbound.message", content: { text: document.querySelector("textarea").value } }));
  if (mode === "hang") location.href = "/hang";
};
</script>`;

async function fixture() {
  const browser = await launchJourneyBrowser();
  const held = [];
  const server = createServer((req, res) => {
    if (req.url.startsWith("/hang")) { held.push(res); return; } // never answers
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(PAGE);
  });
  const wss = new WebSocketServer({ server, path: "/ws" });
  const frames = [];
  wss.on("connection", (ws) => ws.on("message", (raw) => frames.push(JSON.parse(String(raw)))));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const open = async (mode, marker = mode) => {
    const page = await browser.newPage();
    await page.goto(`${base}/?mode=${mode}`);
    await page.waitForFunction(() => window.socket.readyState === WebSocket.OPEN, null, { timeout: 3_000 });
    await page.locator("textarea").fill(`G431-${marker}`);
    return page;
  };
  const close = async () => {
    for (const res of held) res.destroy();
    await browser.close();
    wss.close();
    await new Promise((resolve) => server.close(resolve));
  };
  const messages = () => frames.map((x) => x.content.text);
  const expectSent = async (expected) => {
    await waitUntil(() => frames.length >= expected.length, 3_000, "missing inbound frame");
    assert.deepEqual(messages(), expected);
  };
  return { open, messages, expectSent, close };
}

test("OCV5-431: a click whose navigation never commits hangs locator.click but not clickSend", async () => {
  const f = await fixture();
  try {
    const before = await f.open("hang", "control");
    await assert.rejects(before.getByRole("button", { name: "发送", exact: true }).click({ timeout: 3_000 }),
      /waiting for scheduled navigations to finish|Timeout/);
    await f.expectSent(["G431-control"]);
    const page = await f.open("hang");
    const logs = [];
    const started = Date.now();
    await clickSend(page, (line) => logs.push(line), 3_000);
    assert.ok(Date.now() - started < 2_000, `clickSend took ${Date.now() - started}ms`);
    await f.expectSent(["G431-control", "G431-hang"]);
    assert.match(logs.join("\n"), /send_click_navigation_request \["main \/hang"\]/);
  } finally {
    await f.close();
  }
});

test("OCV5-431: clickSend waits for an enabled button and refuses a covered one", async () => {
  const f = await fixture();
  try {
    const late = await f.open("late");
    assert.equal(await late.locator("button").isEnabled(), false);
    await Promise.all([
      clickSend(late, () => {}, 3_000),
      late.evaluate(() => setTimeout(() => { document.querySelector("button").disabled = false; }, 300)),
    ]);
    await f.expectSent(["G431-late"]);
    const covered = await f.open("cover");
    await assert.rejects(clickSend(covered, () => {}, 3_000), /发送 button is covered by div#cover\[role=dialog\]/);
    assert.deepEqual(f.messages(), ["G431-late"]);
  } finally {
    await f.close();
  }
});
