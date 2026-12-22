// node evals/openui-science-board/replay.mjs OUT [RELEASE/assets http://127.0.0.1:18790]
// Only synthetic messages + fixtures. Use real compiled Markdown, SVG and exports;
// replace the browser shell only and never send credentials or hit an account API.
import assert from "node:assert/strict";
import { checkTraceWorker } from "./large.mjs";
import { tsImport } from "tsx/esm/api";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync, strFromU8 } from "fflate";
import { chromium } from "playwright-core";
import { resolveBrowserExecutable } from "../../scripts/lib/resolve-browser.mjs";

const out = resolve(process.argv[2] || "science-board-results");
const { decode } = await tsImport("../../packages/web-react/src/components/iui/openui/science/board/state.ts", import.meta.url);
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
  const context = await browser.newContext({ viewport: { width, height: 960 }, hasTouch: touch, acceptDownloads: true });
  const errors = [], loaded = new Set();
  context.on("response", r => {
    if (r.status() !== 200) errors.push(r.status() + ": " + r.url());
    else loaded.add(new URL(r.url()).pathname);
  });
  await context.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin === origin && route.request().method() === "GET" && !url.search) {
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
  try {
    return await exercise({ page, context, origin, width, touch, errors, loaded });
  } catch (error) {
    const state = await page.evaluate(() => ({
      scene: document.querySelector("main")?.dataset.case,
      board: document.querySelector("[data-science-board]")?.dataset,
      field: document.querySelector("[data-science-field]")?.dataset,
      trace: document.querySelector("[data-science-traces]")?.dataset,
      controls: Array.from(document.querySelectorAll("button,input,select"), el =>
        [el.getAttribute("aria-label") || el.innerText, el.value, el.disabled]),
      body: document.body.innerText.slice(0, 1200),
    })).catch(e => e.message);
    console.error("science board replay failed", JSON.stringify({ width, state, errors }));
    await page.screenshot({ path: join(out, width + "-error.png"), timeout: 2500 }).catch(() => {});
    throw error;
  } finally {
    await context.close();
  }
}

async function exercise({ page, context, origin, width, touch, errors, loaded }) {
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
  }, entry);

  const panel = page.locator("section[data-science-board]");
  const action = name => panel.getByRole("button", { name, exact: true });
  const input = name => panel.getByLabel(name, { exact: true });
  const main = panel.locator("svg[data-board-main]");
  const method = input("分析方法");
  const reading = panel.locator("[data-board-readout]");
  const until = (fn, arg) => page.waitForFunction(fn, arg, { polling: 60 });
  const stats = {}, downloads = {};
  const show = async (key, code = example(key)) => {
    await page.evaluate(([k, s]) => window.reply(k, s), [key, code]);
    await page.locator('[data-case="' + key + '"]').waitFor({ state: "attached" });
  };
  async function snap(key) {
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1), "board overflow: " + key);
    assert.ok(await page.locator("[data-iui=openui]").evaluate(el => el.scrollWidth <= el.clientWidth + 1), "card overflow: " + key);
    // The production root is a fixed-height scroller. Expand only while taking
    // evidence so the capture includes both ends of a taller-than-screen plot.
    const size = page.viewportSize();
    const h = Math.ceil((await panel.boundingBox()).height);
    try {
      if (h + 120 > size.height) await page.setViewportSize({ width, height:h+120 });
      await panel.screenshot({ path: join(out, width + "-" + key + ".png") });
    } finally { await page.setViewportSize(size); }
  }
  const tools = async () => {
    const trigger = panel.getByText("图表详情", { exact:true });
    await trigger.waitFor();
    if (!await trigger.evaluate(el => el.closest("details").open)) await trigger.click();
    assert.equal(await panel.locator('input[type="file"]').count(), 0);
  };
  const fromPlot = async () => {
    await page.getByRole("button", { name:"数据与说明", exact:true }).click();
    await page.getByRole("button", { name:"科研工作台", exact:true }).click();
    await main.waitFor();
  };
  async function download(type, suffix = type) {
    await tools();
    await input("工作台导出格式").selectOption(type);
    const [file] = await Promise.all([page.waitForEvent("download"), action("导出工作台").click()]);
    assert.ok(file.suggestedFilename().toLowerCase().endsWith("." + suffix), file.suggestedFilename());
    const tag = width + "-" + await method.inputValue() + "." + suffix;
    await file.saveAs(join(out, tag));
    const bytes = readFileSync(join(out, tag));
    assert.ok(bytes.length);
    downloads[tag] = bytes.length;
    return bytes;
  }
  const rows = bytes => bytes.toString().trim().split(/\r?\n/).slice(1)
    .map(line => line.split(",").map(s => Number(s.replaceAll('"', ""))));
  const checkMethod = async value => {
    await tools();
    await method.selectOption(value);
    await until(v => document.querySelector("[aria-label=分析方法]")?.value === v, value);
    await reading.waitFor();
    assert.doesNotMatch(await reading.innerText(), /NaN|Infinity/);
    assert.ok(await main.evaluate(el => !!el.querySelector("path,circle") && !/NaN|Infinity/.test(el.innerHTML)));
  };
  async function drag(locator) {
    await locator.scrollIntoViewIfNeeded();
    const box = await locator.boundingBox();
    assert.ok(box?.width > 180 && box.width <= width, JSON.stringify(box));
    const x = box.x + box.width * 0.31, y = box.y + box.height * 0.52, dx = box.width * 0.36;
    if (touch) {
      const cdp = await context.newCDPSession(page);
      for (const [type, delta] of [["touchStart", 0], ["touchMove", dx / 3], ["touchMove", dx], ["touchEnd"]]) {
        await cdp.send("Input.dispatchTouchEvent", { type, touchPoints: delta === undefined ? [] : [{ x: x + delta, y }] });
      }
      await cdp.detach();
    } else {
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + dx, y, { steps: 4 });
      await page.mouse.up();
    }
  }

  await show("invalid", 'root = Col([v])\nv = ScienceBoard("拒绝","signal",fetch("https://invalid.example/rejected"))');
  await page.locator("[data-openui-fallback]").waitFor();
  assert.equal(await panel.count(), 0);

  await show("signal");
  await main.waitFor();
  await reading.waitFor();
  assert.equal(await panel.locator('input[type="file"]').count(), 0);
  assert.equal(await method.isVisible(), false);
  assert.equal(await action("导出工作台").isVisible(), false);
  await snap("first-view");
  await tools();
  assert.equal(await method.inputValue(), "fft");
  assert.equal(Number(await panel.getAttribute("data-count")), 256);
  const spectrum = rows(await download("csv"));
  const bins = [spectrum.find(([f]) => f === 16), spectrum.find(([f]) => f === 40)];
  assert.ok(Math.abs(bins[0]?.[1] - 1) < 1e-6 && Math.abs(bins[1]?.[1] - 0.42) < 1e-6, JSON.stringify(bins));
  stats.fft = bins;
  await snap("signal");
  const original = await reading.innerText();
  await drag(main);
  await until(() => {
    const n = Number(document.querySelector("[data-science-board]")?.dataset.count);
    return n >= 16 && n < 256;
  });
  stats.selection = Number(await panel.getAttribute("data-count"));
  assert.notEqual(await reading.innerText(), original);
  await snap("selection");
  await action("全部样本").click();
  await until(() => document.querySelector("[data-science-board]")?.dataset.count === "256");
  for (const v of ["psd", "filter", "correlation", "stft"]) {
    await checkMethod(v);
    await download("csv");
  }
  await snap("spectrogram");
  await action("大图查看").click();
  const preview = page.getByRole("dialog",{ name:"查看科研图" });
  await preview.getByLabel("查看倍率").selectOption("2");
  assert.ok((await preview.locator("svg").boundingBox()).width > width * 1.5);
  await preview.getByRole("button",{name:"返回",exact:true}).click();
  await preview.waitFor({state:"detached"});

  await show("fit");
  await checkMethod("linear");
  const fit = rows(await download("csv"));
  assert.equal(fit.length, 8);
  assert.ok(fit.every(([x, y, predicted], i) => x === i && y === 2*i + 3 && Math.abs(y - predicted) < 1e-7));
  stats.fit = await reading.innerText();
  await action("编辑图形").click();
  const title = "驱动信号标定";
  await input("图表标题").fill(title);
  await input("曲线线宽").selectOption("3");
  await main.getByText(title, { exact: true }).first().waitFor();
  await snap("editor");
  await action("保存版本").click();
  await checkMethod("quadratic");
  await action("版本记录").click();
  await action("恢复版本").click();
  await until(() => document.querySelector("[aria-label=分析方法]")?.value === "linear");
  await main.getByText(title, { exact: true }).first().waitFor();

  const svg = (await download("svg")).toString();
  assert.match(svg, /<svg\b/);
  assert.ok(svg.includes(title) && svg.includes("<path"));
  assert.equal((svg.match(/<circle\b/g) ?? []).length, 8, "Export should not include the cursor");
  assert.doesNotMatch(svg, /<script|<foreignObject|javascript:|NaN|Infinity/i);
  const xml = strFromU8(unzipSync(new Uint8Array(await download("pptx")))["ppt/slides/slide1.xml"]);
  assert.ok(xml.includes(title) && xml.includes("<a:custGeom>") && !xml.includes("<p:pic"));
  const vector = (await download("vector", "pdf")).toString("latin1");
  assert.ok(vector.startsWith("%PDF-") && vector.includes("%%EOF"));
  assert.doesNotMatch(vector, /\/Subtype\s*\/Image\b/);
  const tiff = await download("tiff");
  assert.ok(["49492a00", "4d4d002a"].includes(tiff.subarray(0, 4).toString("hex")));
  const tex = unzipSync(new Uint8Array(await download("tex", "zip")));
  for (const file of ["figure.tex", "standalone.tex", "figure.pdf"]) assert.ok(tex[file]?.length, file);
  // Validate snapshots using the same strict decoder, not an upload widget.
  const saved = decode((await download("json")).toString());
  assert.equal(saved.now.style.title, title);
  assert.equal(saved.now.method, "linear");
  assert.equal(saved.now.style.lineWidth, 3);
  assert.deepEqual(saved.now.session.input.rows, fit.map(([x,y]) => [x,y]));
  assert.throws(() => decode('{"format":"forged","version":10000,"script":"alert(1)"}'));
  await checkMethod("exponential");
  await action("版本记录").click();
  await action("恢复版本").click();
  await until(() => document.querySelector("[aria-label=分析方法]")?.value === "linear");
  await main.getByText(title, { exact: true }).first().waitFor();
  await tools();
  assert.equal(await method.inputValue(), "linear");
  assert.equal(await reading.innerText(), stats.fit);
  await action("返回单图").click();
  await fromPlot();
  await main.getByText(title,{ exact:true }).first().waitFor();

  await show("field");
  const field = panel.locator("[data-science-field]");
  const canvas = field.locator("canvas[data-field-canvas]");
  await canvas.scrollIntoViewIfNeeded();
  assert.equal(await panel.locator('input[type="file"]').count(), 0);
  await until(() => ["webgl", "canvas"].includes(document.querySelector("[data-science-field]")?.dataset.backend));
  stats.backend = await field.getAttribute("data-backend");
  const yaw = await field.getAttribute("data-yaw");
  await drag(canvas);
  await until(initial => document.querySelector("[data-science-field]")?.dataset.yaw !== initial, yaw);
  const slice = field.locator("[data-slice]");
  const initial = await slice.innerText();
  await input("截面位置").fill("35");
  await until(old => document.querySelector("[data-slice]")?.innerText !== old, initial);
  stats.slice = await slice.innerText();
  stats.backend = await field.getAttribute("data-backend");
  await snap("field");
  await input("场景来源").selectOption("wave");
  await action("播放波场").click();
  await until(() => Number(document.querySelector("[data-science-field]")?.dataset.phase) > 0);
  await action("暂停波场").click();
  await input("场景来源").selectOption("dipole");
  await panel.locator('[data-model="dipole"]').waitFor();

  await show("large");
  const traces = panel.locator("[data-science-traces]");
  await traces.waitFor();
  assert.equal(await traces.locator('input[type="file"]').count(), 0);
  if (!touch) await checkTraceWorker(page, out, asset("trace.worker"));
  await action("百万点示例").click();
  await traces.locator("[data-trace-plot]").waitFor();
  stats.total = Number(await traces.getAttribute("data-total"));
  assert.equal(stats.total, 1_000_000);
  await action("定位峰值").click();
  await until(() => {
    const n = Number(document.querySelector("[data-science-traces]")?.dataset.count);
    return n > 0 && n <= 4096;
  });
  stats.detail = Number(await traces.getAttribute("data-count"));
  const [raw] = await Promise.all([page.waitForEvent("download"), action("选段 CSV").click()]);
  const traceFile = join(out, width + "-trace.csv");
  await raw.saveAs(traceFile);
  const detail = rows(readFileSync(traceFile));
  assert.equal(detail.length, stats.detail);
  assert.ok(detail.some(([time, voltage]) => time === 500 && voltage === 9), "peak lost in selected samples");
  await snap("large");
  await action("送回分析").click();
  await main.waitFor();
  assert.equal(Number(await panel.getAttribute("data-count")), stats.detail);

  await show("linked");
  await main.waitFor();
  await checkMethod("stats");
  await show("legacy", 'root = Col([v])\nv = Science("数据","line")');
  await fromPlot();
  assert.deepEqual(errors, []);
  for (const name of ["OpenUiBlock", "MarkdownImpl", "appLazyViews"]) assert.ok(loaded.has(asset(name)));
  return { width, touch, stats, downloads, errors };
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
