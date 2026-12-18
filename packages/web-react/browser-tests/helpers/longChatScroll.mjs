import assert from "node:assert/strict";
import { BOARD_SESSION } from "../process-disclosure-story.mjs";

function longHistory() {
  const rows = [];
  const start = Date.now() - 300 * 30000;
  for (let i = 0; i < 300; i++) {
    const id = `q${i}`;
    const ts = start + i * 30000;
    rows.push({ id, role: "user", text: `问题 ${i}`, ts, status: "replied" });
    const owner = { _clientMessageId: id, _turnOwnerId: id };
    if (i % 3 === 0) rows.push({
      ...owner, id: `t${i}`, role: "tool", toolName: "Bash", text: "终端",
      inputJson: { command: `echo ${i}` }, output: "ok", _completed: true, ts: ts + 3000,
    });
    const extra = i % 5 === 0 ? `\n\n~~~js\n${"const n = 1;\n".repeat(10)}~~~` : "\n\n- 核对数量\n- 更新汇总";
    rows.push({
      ...owner, id: `a${i}`, role: "assistant", ts: ts + 15000,
      text: `第 ${i} 项：**核对原始记录**。${"长段落要能看清。".repeat(i % 9 + 1)}${extra}`,
      usage: { costCredits: "3", totalTokens: 420, inputTokens: 280, outputTokens: 140 },
    });
  }
  return rows.map((row, i) => ({
    ...row, _source: "server", _orderSeq: 100 + i, _seq: 100 + i, _timelineRecord: true,
    _timelineUnitKey: `unit:${100 + i}:${row.id}`,
  }));
}

export async function checkLongChatScroll({ browser, preview, width, until }) {
  const { store } = preview;
  const { board, older } = store;
  const clock = store.clocks[BOARD_SESSION];
  const { createdAt } = clock;
  const mobile = width === 390;
  const context = await browser.newContext({ viewport: { width, height: 844 }, isMobile: mobile, hasTouch: mobile });
  try {
    store.board = longHistory();
    store.older = [];
    clock.createdAt = store.board[0].ts - 3000;
    store.revision++;
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(preview.url);
    const chat = page.locator(".chat-scroll-area");
    const read = () => chat.evaluate(el => {
      const list = el.querySelector("[data-timeline-window-count]");
      const rect = el.getBoundingClientRect();
      const rows = Array.from(el.querySelectorAll("[data-chat-virtual-key]"), row => {
        const r = row.getBoundingClientRect();
        return { key: row.dataset.chatVirtualKey, top: r.top - rect.top, bottom: r.bottom - rect.top };
      });
      return {
        y: el.scrollTop, gap: el.scrollHeight - el.clientHeight - el.scrollTop,
        count: Number(list?.dataset.timelineWindowCount),
        visible: rows.filter(row => row.bottom > 0 && row.top < rect.height),
      };
    });
    await chat.locator('[data-chat-virtual-key$=":a299"]').waitFor({ state: "attached" });
    await until("long chat pinned", async () => {
      const s = await read();
      return s.y > 3000 && s.gap < 2 && s.count === 80;
    });
    const box = await chat.boundingBox();
    const x = Math.round(box.x + box.width * 0.3);
    const y = Math.round(box.y + box.height * 0.2);
    await page.mouse.move(x, y);
    const cdp = await context.newCDPSession(page);
    const drag = async distance => {
      const touch = (type, dy) => cdp.send("Input.dispatchTouchEvent", {
        type, touchPoints: type === "touchEnd" ? [] : [{ x, y: y + dy, id: 1 }],
      });
      await touch("touchStart", 0);
      for (let i = 1; i <= 12; i++) await touch("touchMove", Math.round(distance * i / 12));
      await page.waitForTimeout(110);
      await touch("touchEnd", 0);
    };
    if (mobile) {
      for (let i = 0; i < 4; i++) await drag(Math.floor(box.height * 0.54));
    } else {
      for (let i = 0; i < 16; i++) await page.mouse.wheel(0, -90);
    }
    await page.waitForTimeout(420);
    const first = await read();
    assert.ok(first.gap > 1000 && first.visible.length > 0, JSON.stringify(first));
    // Land just below the threshold, then cross it with a trusted input.
    await page.mouse.wheel(0, Math.round(320 - first.y));
    await until("initial page measured", async () => {
      const s = await read();
      return Math.abs(s.y - 320) <= 2 && s.count === 80 && s.visible[0]?.key.endsWith(":a265");
    });
    await page.waitForTimeout(350);
    const before = await read();
    const reading = before.visible[0];
    if (mobile) await drag(260);
    else await page.mouse.wheel(0, -255);
    await until("one local page", async () => (await read()).count > 80);
    await page.waitForTimeout(400);
    const after = await read();
    const anchor = after.visible.find(row => row.key === reading.key);
    console.log("LONG_SCROLL", JSON.stringify({ width, gap: first.gap, reading, anchor, count: after.count }));
    assert.equal(after.count, 160);
    assert.ok(anchor, "the actual reading row must still be in view");
    assert.ok(Math.abs(anchor.top - reading.top - 255) < (mobile ? 28 : 3), "no layout displacement beyond input");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
    store.board = board;
    store.older = older;
    clock.createdAt = createdAt;
    store.revision++;
  }
}
