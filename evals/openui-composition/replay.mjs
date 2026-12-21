// Local regression proof, no assistant transcripts, network services, or model calls.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { buildHarnessPage, serveHarnessPage } from "../../packages/web-react/browser-tests/harness-page.mjs";
import { resolveBrowserExecutable } from "../../scripts/lib/resolve-browser.mjs";

const out = resolve(process.argv[2] ?? "composition-results");
mkdirSync(out, { recursive: true });
const assets = mkdtempSync(join(out, "assets-"));
await buildHarnessPage({ harness: "../../../evals/openui-composition/page.tsx", assetDir: assets });
const server = await serveHarnessPage(assets);
const browser = await chromium.launch({ executablePath: resolveBrowserExecutable(), headless: true });
const rows = [];
// Two seconds of silence; the browser really decodes and seeks the asset.
const wav = Buffer.alloc(16044, 128);
wav.write("RIFF"); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(8000, 28); wav.writeUInt16LE(1, 32);
wav.writeUInt16LE(8, 34); wav.write("data", 36); wav.writeUInt32LE(wav.length - 44, 40);

try {
  // Import the actual application shell once. Each case mounts a fresh keyed tree.
  const page = await browser.newPage({ viewport: { width: 360, height: 1440 } });
  const errors = [];
  page.setDefaultTimeout(12000);
  page.on("pageerror", e => errors.push(e.message));
  let requests = 0;
  await page.route("**/*", r => {
    const url = r.request().url();
    if (!url.startsWith(server.url)) { errors.push("unexpected request"); return r.abort(); }
    if (url !== server.url + "fixture.wav") return r.continue();
    requests++;
    const start = Number(r.request().headers().range?.match(/bytes=(\d+)-/)?.[1] ?? 0);
    return r.fulfill({ contentType: "audio/wav", status: 206, headers: {
      "Accept-Ranges": "bytes", "Content-Range": "bytes " + start + "-" + (wav.length - 1) + "/" + wav.length,
    }, body: wav.subarray(start) });
  });
  await page.goto(server.url);
  for (const width of [360, 960]) for (const theme of ["light", "dark"]) for (const reduce of [false, true]) {
    requests = 0;
    await page.setViewportSize({ width, height: 1440 });
    await page.emulateMedia({ colorScheme: theme, reducedMotion: reduce ? "reduce" : "no-preference" });
    await page.evaluate(t => {
      document.documentElement.classList.toggle("dark", t === "dark");
      document.getElementById("root").style.overflow = "auto";
    }, theme);
    const old = await page.locator("main").elementHandle();
    await page.evaluate(key => { location.hash = key; }, [width, theme, reduce].join("-"));
    await page.waitForFunction(el => !el.isConnected, old);
    await old.dispose();
    const root = page.locator('[data-iui="openui"]').first();
    const grid = root.locator("[data-oui-adaptive-grid]");
    const tab = root.getByRole("tab", { name: "早间" });
    await tab.waitFor().catch(async err => { console.error(errors, (await page.locator("body").innerText()).slice(0, 350)); throw err; });
    await page.evaluate(() => document.fonts.ready);
    const columns = await grid.evaluate(el => getComputedStyle(el).gridTemplateColumns.split(" ").length);
    assert.equal(columns, width === 360 ? 1 : 3);
    const before = await grid.screenshot({ animations: "disabled" });
    const start = await page.evaluate(() => performance.now());
    await tab.press("ArrowRight");
    await root.getByText("18分钟", { exact: true }).first().waitFor();
    assert.equal(await root.getByRole("tab", { selected: true }).innerText(), "高峰");
    assert.equal(await root.getByRole("slider", { name: /查看数据点/ }).getAttribute("aria-valuenow"), "2");
    assert.equal(await grid.locator(".oc-oui-v-key").last().innerText(), "18分钟");
    const ms = await page.evaluate(t => Math.round(performance.now() - t), start);
    const compileMs = Number(await root.getAttribute("data-compile-ms"));
    assert.ok(Number.isFinite(compileMs) && compileMs >= 0);
    const after = await grid.screenshot({ animations: "disabled" });
    assert.ok(!before.equals(after), "a change in the shared sample must change the metric pixels");
    const report = await root.evaluate(el => {
      const checks = {
        fits: [el, ...el.querySelectorAll("[data-oui-adaptive-grid],[role=tabpanel],button")].every(n => n.scrollWidth <= n.clientWidth + 1),
        named: [...el.querySelectorAll("button,input,[role=slider]")].every(n => n.getAttribute("aria-label") || n.textContent.trim()),
        targets: [...el.querySelectorAll("button")].every(n => n.getBoundingClientRect().height >= 43),
        focus: document.activeElement?.getAttribute("aria-selected") === "true",
        reduced: !matchMedia("(prefers-reduced-motion: reduce)").matches || !!el.textContent.includes("已关闭自动动画"),
      };
      return { checks, score: Object.values(checks).filter(Boolean).length * 20, surface: getComputedStyle(el).backgroundColor };
    });
    assert.equal(report.score, 100, JSON.stringify(report));
    if (!reduce) await root.screenshot({ path: join(out, width + "-" + theme + ".png"), animations: "disabled" });
    await root.getByRole("button", { name: "回到早间" }).click();
    assert.ok(before.equals(await grid.screenshot({ animations: "disabled" })), "reset must restore the metric pixels");
    assert.equal(requests, 0);
    await page.getByRole("button", { name: "音频 · 通勤" }).click();
    await page.waitForFunction(() => document.querySelector("audio")?.duration === 2);
    await page.getByText("字幕与时间点").click();
    await page.getByRole("button", { name: /0:01/ }).click();
    await page.locator("[data-oui-subtitle]").filter({ hasText: "高峰" }).waitFor();
    assert.ok(requests > 0);
    assert.equal(await page.locator("audio").evaluate(el => el.paused && el.currentTime === 1), true);
    // Negative control: force a genuine overflow and require exactly one local correction.
    await page.setViewportSize({ width: 960, height: 1440 });
    await page.waitForFunction(() => {
      const grid = document.querySelector("[data-oui-adaptive-grid]");
      return grid.clientWidth >= 660 && grid.lastElementChild.clientWidth < 350;
    });
    await grid.evaluate(el => { el.lastElementChild.style.minWidth = "350px"; });
    await root.locator('[data-repaired="true"] [data-columns="1"]').waitFor();
    assert.equal(await grid.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
    assert.deepEqual(errors, []);
    console.log("verified", width, theme, reduce);
    rows.push({ width, theme, reduce, columns, compileMs, ms, ...report });
  }
  await page.close();
  assert.notEqual(rows[0].surface, rows[2].surface, "themes must be visually distinct");
  writeFileSync(join(out, "results.json"), JSON.stringify(rows, null, 2));
  console.table(rows.map(({ checks, ...row }) => row));
} finally {
  await browser.close();
  await server.close();
}
