// Production Markdown + component registry, synthetic message only. No account or network services.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { chromium } from "playwright-core";
import { resolveBrowserExecutable } from "../../scripts/lib/resolve-browser.mjs";
import { buildHarnessPage, serveHarnessPage } from "../../packages/web-react/browser-tests/harness-page.mjs";

const out = resolve(process.argv[2] || "spatial-results");
mkdirSync(out, { recursive: true });
const assets = mkdtempSync(join(out, "assets-"));
await buildHarnessPage({ harness: "../../../evals/openui-spatial/page.tsx", assetDir: assets });
const browser = await chromium.launch({ executablePath: resolveBrowserExecutable(), headless: true });
const server = await serveHarnessPage(assets);
const rows = [];
try {
  for (const width of [960, 360]) {
    const touch = width === 360;
    const page = await browser.newPage({ viewport: { width, height: touch ? 840 : 1050 }, hasTouch: touch });
    page.setDefaultTimeout(10000);
    const cdp = await page.context().newCDPSession(page);
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.route("**/*", route => {
      if (route.request().url().startsWith(server.url)) return route.continue();
      errors.push("unexpected request");
      return route.abort();
    });
    await page.goto(server.url);
    await page.evaluate(() => { document.getElementById("root").style.overflow = "auto"; });
    const blocks = page.locator('[data-iui="openui"]');
    const rope = blocks.first(), house = blocks.nth(1);
    const handle = rope.locator("[data-oui-drag-handle]");
    const camera = house.locator("[data-oui-camera]");
    const viewport = camera.locator("[data-oui-viewport]");
    const play = (panel, name) => panel.getByRole("button", { name, exact: true }).click();
    await handle.waitFor();
    await viewport.waitFor();
    await page.evaluate(() => document.fonts.ready);
    const drag = async (el, dx, dy) => {
      await el.scrollIntoViewIfNeeded();
      const box = await el.boundingBox();
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      if (touch) {
        const send = (type, touchPoints) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
        await send("touchStart", [{ x, y }]);
        await send("touchMove", [{ x: x + dx / 2, y: y + dy / 2 }]);
        await send("touchMove", [{ x: x + dx, y: y + dy }]);
        await send("touchEnd", []);
      } else {
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + dx, y + dy, { steps: 6 });
        await page.mouse.up();
      }
    };
    for (const theme of ["light", "dark"]) {
      await page.evaluate(t => document.documentElement.classList.toggle("dark", t === "dark"), theme);
      const size = (await rope.locator("[data-oui-diagram] svg").boundingBox()).width / 320;
      const total = rope.locator(".oc-oui-v-key").last();
      const initial = await total.innerText();
      await drag(handle, -62 * size, -36 * size);
      const moved = await handle.evaluate(e => [Number(e.dataset.x), Number(e.dataset.y)]);
      assert.ok(Math.abs(moved[0] - 134) <= 2 && Math.abs(moved[1] - 94) <= 2, "drag: " + moved);
      assert.notEqual(await total.innerText(), initial);
      await handle.press("Shift+ArrowRight");
      assert.equal(Number(await handle.getAttribute("data-x")), moved[0] + 10);
      await rope.screenshot({ path: join(out, width + "-" + theme + "-rope.png") });
      await play(rope, "恢复绳索");
      assert.equal(await total.innerText(), initial);

      await viewport.scrollIntoViewIfNeeded();
      const faces = () => viewport.locator("polygon").evaluateAll(els => els.map(e => e.getAttribute("points")));
      const start = await faces();
      assert.ok(start.length > 3);
      await drag(viewport, touch ? 65 : 100, touch ? 0 : -40);
      assert.notEqual(await camera.getAttribute("data-yaw"), "32");
      if (!touch) assert.notEqual(await camera.getAttribute("data-pitch"), "24");
      assert.notDeepEqual(await faces(), start);
      await play(house, "放大");
      assert.equal(await camera.getAttribute("data-zoom"), "1.1");
      await play(house, "侧视");
      assert.equal(await camera.getAttribute("data-yaw"), "90");
      assert.equal(await camera.getAttribute("data-pitch"), "0");
      await play(house, "恢复视角");
      assert.deepEqual(await faces(), start);
      assert.equal(await camera.getAttribute("data-zoom"), "1");
      await house.screenshot({ path: join(out, width + "-" + theme + "-house.png") });
      await camera.evaluate(el => {
        const samples = [];
        const observer = new MutationObserver(() => samples.push([performance.now(), Number(el.dataset.yaw)]));
        observer.observe(el, { attributes: true, attributeFilter: ["data-yaw"] });
        window.readOrbit = () => { observer.disconnect(); return samples; };
      });
      await play(house, "播放");
      await page.waitForFunction(() => Number(document.querySelector("[data-oui-camera]").dataset.yaw) > 60);
      await play(house, "暂停");
      const samples = await page.evaluate(() => window.readOrbit());
      assert.ok(samples.length >= 3 && samples.some(([, yaw]) => !Number.isInteger(yaw)), "continuous samples: " + JSON.stringify(samples));
      assert.ok(samples.slice(1).every(([, angle], i) => angle > samples[i][1]));
      const paused = await camera.getAttribute("data-yaw");
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await camera.getAttribute("data-yaw"), paused);
      await play(house, "播放");
      await drag(viewport, -58, 0);
      assert.equal(await house.locator("[data-oui-timeline]").getAttribute("data-playing"), "false");
      await play(house, "恢复视角");
      await play(rope, "播放");
      await page.waitForFunction(() => Number(document.querySelector("[data-oui-diagram] circle:last-of-type").getAttribute("cx")) > 40);
      await page.emulateMedia({ reducedMotion: "reduce" });
      await rope.getByText(/已减少动态效果/).waitFor();
      assert.ok(await rope.getByRole("button", { name: "播放" }).isDisabled());
      await rope.getByRole("slider", { name: "滑行进度" }).fill("1000");
      assert.equal(await rope.locator("[data-oui-diagram] svg circle").last().getAttribute("cx"), "288");
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await play(rope, "恢复绳索");
      const overflow = await blocks.evaluateAll(els => els.map(el => el.scrollWidth - el.clientWidth));
      assert.deepEqual(overflow, [0, 0]);
      assert.deepEqual(errors, []);
      const elapsed = samples.at(-1)[0] - samples[0][0];
      rows.push({ width, theme, touch, samples: samples.length, elapsedMs: Math.round(elapsed), overflow });
      console.log("verified", rows.at(-1));
    }
    await page.close();
  }
  writeFileSync(join(out, "results.json"), JSON.stringify(rows, null, 2));
} finally {
  await browser.close();
  await server.close();
}
