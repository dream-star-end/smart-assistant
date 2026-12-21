// node evals/openui-cinema/replay.mjs OUT [RELEASE/assets http://127.0.0.1:18790]
// Synthetic replies, actual production Markdown, lazy imports and pixel workers.
// Never sign into an account. Only an isolated browser's document is substituted.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { resolveBrowserExecutable } from "../../scripts/lib/resolve-browser.mjs";

const out = resolve(process.argv[2] || "cinema-results");
const dir = process.argv[3] || fileURLToPath(new URL("../../packages/web-react/dist/assets/", import.meta.url));
const live = process.argv[4];
if (live) assert.equal(live, "http://127.0.0.1:18790", "Only the selfhost front door is supported");
const types = { ".css": "text/css", ".js": "text/javascript", ".woff2": "font/woff2", ".wasm": "application/wasm" };
const files = readdirSync(dir).filter(f => Object.hasOwn(types, extname(f)));
const routes = new Map(files.map(f => ["/assets/" + f, f]));
function asset(name, ext = ".js") {
  const hits = files.filter(f => f.startsWith(name + "-") && f.endsWith(ext));
  assert.equal(hits.length, 1, "Expected one " + name + ext);
  return "/assets/" + hits[0];
}
const entry = { react: asset("react-vendor"), views: asset("appLazyViews"), md: asset("MarkdownImpl") };
const html = '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><link rel="stylesheet" href="' +
  asset("styles", ".css") + '"><body class="bg-bg"><div id="root" style="overflow:auto"></div>';
const example = name => readFileSync(new URL("./" + name + ".openui", import.meta.url), "utf8").trim();
const server = live ? null : createServer((req, res) => {
  if (req.url === "/") return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
  const name = routes.get(req.url);
  if (!name) return res.writeHead(404).end();
  res.writeHead(200, { "Content-Type": types[extname(name)] }).end(readFileSync(join(dir, name)));
});

async function run(browser, origin, width) {
  const touch = width < 500;
  const context = await browser.newContext({ viewport: { width, height: 960 }, hasTouch: touch });
  const errors = [], workers = [], loaded = new Set();
  context.on("response", r => {
    if (r.status() !== 200) errors.push(r.status() + ": " + r.url());
    else loaded.add(new URL(r.url()).pathname);
  });
  await context.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin === origin && route.request().method() === "GET") {
      if (routes.has(url.pathname)) return route.continue();
      if (url.pathname === "/" && route.request().isNavigationRequest()) {
        if (!live) return route.continue();
        const response = await route.fetch({ maxRedirects: 0 });
        if (response.ok() && (await response.text()).includes(asset("main"))) {
          return route.fulfill({ response, body: html });
        }
      }
    }
    errors.push("Blocked unexpected request: " + url.origin + url.pathname);
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(25000);
  page.on("pageerror", e => errors.push(e.message));
  page.on("worker", w => workers.push(new URL(w.url()).pathname));
  try {
    return await exercise({ page, context, origin, width, touch, workers, errors, loaded });
  } catch (error) {
    const state = await page.evaluate(() => ({
      scene: document.querySelector("main")?.dataset.case,
      panel: document.querySelector("[data-oui-cinema]")?.dataset,
      controls: Array.from(document.querySelectorAll("button,input,select"), el =>
        [el.getAttribute("aria-label") || el.innerText, el.value, el.disabled]),
      dialog: !!document.querySelector("dialog[open]"),
      fullscreen: !!document.fullscreenElement,
      hd: document.querySelector("[data-oui-cinema] canvas")?.dataset.diskReady,
      failure: document.querySelector("[data-lab-failure],[data-cinema-fallback]")?.innerText,
      pixels: window.pixels?.(),
    })).catch(e => e.message);
    console.error("cinema replay failed", JSON.stringify({ width, state, workers, errors }));
    await page.screenshot({ path: join(out, width + "-error.png"), timeout: 2500 }).catch(() => {});
    throw error;
  } finally {
    await context.close();
  }
}

async function exercise({ page, context, origin, width, touch, workers, errors, loaded }) {
  await page.goto(origin);
  await page.evaluate(async ({ react, views, md }) => {
    const parts = Object.values(await import(react)).map(p => typeof p === "function" ? p() : p);
    const { createRoot } = parts.find(p => p?.createRoot);
    const { jsx } = parts.find(p => p?.jsx);
    await import(views);
    const { default: Markdown } = await import(md);
    const root = createRoot(document.getElementById("root"));
    window.reply = (key, code) => root.render(jsx("main", {
      className: "mx-auto max-w-3xl p-3 text-fg", "data-case": key,
      children: jsx(Markdown, { children: "\x60\x60\x60openui\n" + code + "\n\x60\x60\x60" }),
    }, key));
    const small = document.createElement("canvas");
    small.width = 160;
    small.height = 90;
    const ctx = small.getContext("2d", { willReadFrequently: true });
    window.pixels = () => {
      const canvas = document.querySelector("[data-oui-cinema] canvas");
      if (!canvas?.width || !canvas.height) return null;
      ctx.clearRect(0, 0, 160, 90);
      ctx.drawImage(canvas, 0, 0, 160, 90);
      const rgba = ctx.getImageData(0, 0, 160, 90).data;
      let warm = 0, cool = 0, center = 0, hash = 0;
      for (let j = 0; j < rgba.length; j += 4) {
        const x = (j / 4) % 160, y = Math.floor(j / 640);
        const r = rgba[j], g = rgba[j + 1], b = rgba[j + 2];
        hash = Math.imul(hash ^ ((r << 16) | (g << 8) | b), 16777619);
        if (r > 170 && r - b > 38) warm++;
        if (b > 135 && b - r > 38) cool++;
        if (x >= 77 && x < 83 && y >= 42 && y < 48) center += (r + g + b) / 108;
      }
      return { warm, cool, center: Math.round(center), hash };
    };
  }, entry);

  const button = name => page.getByRole("button", { name, exact: true });
  const panel = page.locator("[data-oui-cinema]");
  const canvas = panel.locator("canvas");
  const until = (fn, arg) => page.waitForFunction(fn, arg, { polling: 70 });
  const pixels = () => page.evaluate(() => window.pixels());
  const change = async before => until(hash => {
    const current = window.pixels();
    return current && current.hash !== hash;
  }, before.hash);
  const show = async (key, code = example(key)) => {
    await page.evaluate(([k, s]) => window.reply(k, s), [key, code]);
    await page.locator('[data-case="' + key + '"] [data-iui=openui]').waitFor();
  };
  const snap = async key => {
    const card = page.locator("[data-iui=openui]");
    assert.equal(await card.evaluate(el => el.scrollWidth - el.clientWidth), 0, "horizontal overflow: " + key);
    const size = await canvas.boundingBox();
    assert.ok(size && size.width >= 240 && size.width <= width && size.height >= 120, JSON.stringify(size));
    await card.screenshot({ path: join(out, width + "-" + key + ".png") });
  };
  const playing = async value => until(on => {
    const panel = document.querySelector("[data-oui-cinema]");
    return panel && (panel.dataset.playing === "true") === on;
  }, value);
  const ready = () => page.locator('[data-oui-cinema] canvas[data-disk-ready="true"]').waitFor();
  const painted = threshold => until(limit => {
    const canvas = document.querySelector("[data-oui-cinema] canvas");
    return canvas?.width > 1 && canvas.height > 1 && window.pixels()?.cool > limit;
  }, threshold);
  const restored = async () => {
    await until(() => !document.fullscreenElement && !document.querySelector("dialog[open]") &&
      document.querySelector('[data-oui-cinema][data-immersive="false"]') !== null);
    await playing(false);
  };
  const pose = () => panel.evaluate(el => ({
    incline: el.dataset.incline, roll: el.dataset.roll,
    time: el.querySelector('[aria-label="播放进度"]').value,
  }));
  const drag = async () => {
    await canvas.scrollIntoViewIfNeeded();
    const box = await canvas.boundingBox();
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    if (touch) {
      const cdp = await context.newCDPSession(page);
      for (const [type, dx, dy] of [["touchStart", 0, 0], ["touchMove", 22, -8], ["touchMove", 66, -37], ["touchEnd"]]) {
        await cdp.send("Input.dispatchTouchEvent", { type, touchPoints: dx === undefined ? [] : [{ x: x + dx, y: y + dy }] });
      }
    } else {
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 66, y - 37, { steps: 4 });
      await page.mouse.up();
    }
  };

  await show("horizon");
  await ready();
  await button("编辑与复用").waitFor();
  await playing(false);
  const ember = await pixels();
  assert.ok(ember.warm > 55 && ember.center < 65, "Expected a dark core and hot disk: " + JSON.stringify(ember));
  assert.ok(workers.some(url => url.includes("disk.worker")), "high detail must come from the pixel worker");
  assert.ok(!workers.some(url => url.includes("lab.worker")), "native layers must not require QuickJS");
  await snap("horizon");
  await drag();
  await until(() => {
    const { incline, roll } = document.querySelector("[data-oui-cinema]").dataset;
    return Number.isFinite(+incline) && Number.isFinite(+roll) && +incline !== 13 && +roll !== -10;
  });
  await ready();
  await change(ember);
  const beforeLens = await pixels();
  await page.getByLabel("透镜强度", { exact: true }).fill("0");
  await change(beforeLens);
  await page.getByLabel("透镜强度", { exact: true }).fill("108");
  await page.getByLabel("时间倍率", { exact: true }).fill("1.5");
  await page.getByLabel("色谱", { exact: true }).selectOption("ice");
  await ready();
  await until(() => window.pixels()?.cool > 55);
  const ice = await pixels();
  await button("播放").click();
  await playing(true);
  await change(await pixels());
  await button("暂停").click();
  await playing(false);
  const paused = await pixels();
  await button("脉冲").click();
  await change(paused);
  const saved = await pose();
  await button("沉浸全屏").click();
  await page.locator('[data-oui-cinema][data-immersive="true"]').waitFor();
  await button("退出沉浸").waitFor();
  await ready();
  await painted(10);
  const big = await canvas.boundingBox();
  assert.ok(big && big.width >= width * .8, "immersive canvas did not expand");
  await page.screenshot({ path: join(out, width + "-full.png") });
  assert.ok(big.height >= 920, "controls should not crop a focused scene");
  await button("显示控制").click();
  await page.getByLabel("透镜强度", { exact: true }).waitFor();
  await button("收起控制").click();
  await button("退出沉浸").click();
  await restored();
  await ready();
  await painted(55);
  assert.deepEqual(await pose(), saved, "camera or timeline lost on exit");
  assert.equal(await page.getByLabel("色谱", { exact: true }).inputValue(), "ice");
  assert.equal(await page.getByLabel("透镜强度", { exact: true }).inputValue(), "108");
  assert.equal(await page.getByLabel("时间倍率", { exact: true }).inputValue(), "1.5");
  await button("复位").click();
  await ready();
  await until(() => window.pixels()?.warm > 55);
  assert.equal(await page.getByLabel("色谱", { exact: true }).inputValue(), "ember");
  assert.equal(Number(await panel.getAttribute("data-incline")), 13);
  assert.equal(Number(await panel.getAttribute("data-roll")), -10);
  await button("播放").click();
  await playing(true);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await playing(false);
  await until(() => document.querySelector("[data-oui-cinema] button:disabled") !== null);
  assert.ok(await button("播放").isDisabled());
  await page.getByLabel("播放进度", { exact: true }).fill("1");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await show("invalid", example("horizon").replace("270,132]", "270,-1]"));
  await page.locator("[data-cinema-fallback]").waitFor();
  assert.equal(await canvas.count(), 0);
  await show("warp");
  await canvas.waitFor();
  await button("播放").click();
  await playing(true);
  await change(await pixels());
  await button("暂停").click();
  await snap("warp");
  await show("lab", 'root = Col([v])\nv = Lab("自绘","cinema","(t,p)=>[[\'glow\',480,270,150,\'#5588ff\',0.8],[\'beam\',125,250,315+t*90,250,\'#55ccff\',8]]",[],6000)');
  await button("启动实验").click();
  await canvas.waitFor();
  await until(() => window.pixels()?.cool > 5);
  assert.ok(workers.some(url => url.includes("lab.worker")), "missing guest isolation");
  const first = await pixels();
  await button("播放").click();
  await playing(true);
  await until(() => document.querySelector('[aria-label="播放进度"]').valueAsNumber >= 0.3);
  await change(first);
  await button("暂停").click();
  await playing(false);
  const frozen = await pose();
  // The isolated worker may still have a final frame in flight after pause.
  await until(async () => {
    const hash = window.pixels()?.hash;
    await new Promise(resolve => setTimeout(resolve, 120));
    return hash && hash === window.pixels()?.hash;
  });
  assert.deepEqual(await pose(), frozen);
  const stopped = await pixels();
  assert.notEqual(stopped.hash, first.hash);
  await page.getByLabel("播放进度", { exact: true }).fill("5");
  await change(stopped);
  await playing(false);
  const scrubbed = await pose();
  assert.equal(scrubbed.time, "5");
  const lab = await pixels();
  await snap("lab");
  // Force the modal-only path even on a desktop with native fullscreen.
  await page.evaluate(() => {
    Object.defineProperty(document, "fullscreenEnabled", { configurable: true, value: false });
  });
  await button("沉浸全屏").click();
  await page.locator('dialog[open] [data-oui-cinema][data-immersive="true"]').waitFor();
  await painted(5);
  assert.equal(await page.evaluate(() => !!document.fullscreenElement), false);
  await page.keyboard.press("Escape");
  await restored();
  await painted(5);
  assert.deepEqual(await pose(), scrubbed);
  await page.evaluate(() => { delete document.fullscreenEnabled; });
  await button("停止实验").click();
  await button("启动实验").waitFor();
  assert.equal(await canvas.count(), 0);
  assert.equal(await page.locator("[data-lab-failure]").count(), 0);
  assert.deepEqual(errors, []);
  for (const name of ["OpenUiBlock", "MarkdownImpl", "appLazyViews"]) assert.ok(loaded.has(asset(name)));
  return { width, touch, ember, ice, lab, workers, errors };
}

mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ executablePath: resolveBrowserExecutable(), headless: true });
try {
  if (server) await new Promise((ok, fail) => server.on("error", fail).listen(0, "127.0.0.1", ok));
  const origin = live || "http://127.0.0.1:" + server.address().port;
  const results = [];
  for (const width of [960, 360]) {
    const result = await run(browser, origin, width);
    console.log("verified", result);
    results.push(result);
  }
  writeFileSync(join(out, "results.json"), JSON.stringify(results, null, 2));
} finally {
  await browser.close();
  server?.close();
}
