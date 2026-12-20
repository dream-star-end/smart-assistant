import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildHarnessPage, serveHarnessPage } from "../../packages/web-react/browser-tests/harness-page.mjs";
import { resolveBrowserExecutable } from "../../scripts/lib/resolve-browser.mjs";

const { chromium } = createRequire(import.meta.url)("playwright-core");
const here = dirname(fileURLToPath(import.meta.url));
const web = resolve(here, "../../packages/web-react");
const out = resolve(process.argv[2] ?? "motion-results");
const assets = join(out, "assets");
mkdirSync(out, { recursive: true });
await buildHarnessPage({ harness: "../../../evals/openui-motion/motion.tsx", assetDir: assets });
const server = await serveHarnessPage(assets);
const browser = await chromium.launch({ executablePath: process.env.OC_E2E_BROWSER || resolveBrowserExecutable(), headless: true });
const rows = [];
try {
  for (const [width, height] of [[360, 844], [960, 900]]) {
    for (const theme of ["light", "dark"]) {
      for (const reduce of [false, true]) {
        const context = await browser.newContext({ viewport: { width, height }, colorScheme: theme,
          reducedMotion: reduce ? "reduce" : "no-preference" });
        const page = await context.newPage();
        const errors = [];
        page.on("pageerror", (e) => errors.push(e.message));
        await page.goto(server.url);
        const root = page.locator('[data-iui="openui"]');
        const play = root.getByRole("button", { name: "播放动画" });
        const next = root.getByRole("button", { name: "下一帧" });
        const reset = root.getByRole("button", { name: "恢复默认" });
        assert.equal(await root.locator('input[type="range"]').inputValue(), "1");
        if (reduce) {
          await play.click();
          assert.equal(await root.locator('[data-oui-playback]').getAttribute("data-oui-playing"), "false");
          assert.ok((await root.innerText()).includes("已关闭自动动画"));
        } else {
          await play.click();
          await page.waitForTimeout(360);
          assert.equal(await root.locator('input[type="range"]').inputValue(), "2");
          await root.getByRole("button", { name: "暂停播放" }).click();
        }
        await next.click();
        await root.locator('input[type="range"]').waitFor({ state: "visible" });
        const expectedNext = reduce ? "2" : "3";
        const expectedDetail = reduce ? "小球经过中点" : "小球到达目标";
        await page.waitForFunction((value) => document.querySelector('input[type="range"]')?.value === value, expectedNext);
        assert.equal(await root.locator('input[type="range"]').inputValue(), expectedNext);
        assert.equal(await root.locator('[aria-live="polite"]').innerText(), expectedDetail);
        const overflow = await root.evaluate((el) => {
          const d = document.documentElement; const r = el.getBoundingClientRect();
          return Math.max(d.scrollWidth - d.clientWidth, el.scrollWidth - el.clientWidth, -r.left, r.right - d.clientWidth);
        });
        assert.ok(overflow <= 1);
        await reset.click();
        await page.waitForFunction(() => document.querySelector('input[type="range"]')?.value === "1");
        assert.equal(await root.locator('input[type="range"]').inputValue(), "1");
        assert.deepEqual(errors, []);
        rows.push({ width, height, theme, reduce, overflow, reset: true });
        await context.close();
      }
    }
  }
} finally {
  await browser.close();
  server.close();
}
console.log(JSON.stringify({ cases: rows.length, rows }));
