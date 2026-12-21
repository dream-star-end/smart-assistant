// node evals/openui-science/replay.mjs OUT [RELEASE/assets http://127.0.0.1:18790]
// Only synthetic messages + fixtures. Use real compiled Markdown, SVG and exports;
// replace the browser shell only and never send credentials or hit an account API.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { unzipSync, strFromU8 } from "fflate";
import { chromium } from "playwright-core";
import { resolveBrowserExecutable } from "../../scripts/lib/resolve-browser.mjs";

const out = resolve(process.argv[2] || "science-results");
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
      panel: document.querySelector("[data-oui-science]")?.dataset,
      controls: Array.from(document.querySelectorAll("button,input,select"), el =>
        [el.getAttribute("aria-label") || el.innerText, el.value, el.disabled]),
      body: document.body.innerText.slice(0, 1200),
    })).catch(e => e.message);
    console.error("science replay failed", JSON.stringify({ width, state, errors }));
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

  const stats = {}, downloads = {};
  const panel = page.locator("[data-oui-science]");
  const picture = panel.locator("svg[data-science-plot]");
  const button = name => panel.getByRole("button", { name, exact: true });
  const until = (fn, arg) => page.waitForFunction(fn, arg, { polling: 70 });
  const reply = (key, code) => page.evaluate(([k, s]) => window.reply(k, s), [key, code]);
  async function show(mode, code = 'root = Col([v])\nv = Science("实验 · ' + mode + '","' + mode + '")') {
    await reply(mode, code);
    await page.locator('[data-case="' + mode + '"] [data-mode="' + mode + '"] svg[data-science-plot]').waitFor();
    const size = await picture.boundingBox();
    assert.ok(size && size.width > 210 && size.width <= width && size.height > 100, JSON.stringify(size));
    assert.ok(await page.locator("[data-iui=openui]").evaluate(el => el.scrollWidth <= el.clientWidth + 1), "overflow: " + mode);
    stats[mode] = await picture.evaluate(svg => ({
      marks: svg.querySelectorAll("circle,path,line,polyline,polygon,rect").length,
      labels: svg.querySelectorAll("text").length,
      valid: !/NaN|Infinity/.test(svg.innerHTML) && !svg.querySelector("script,foreignObject,image,a"),
    }));
    assert.ok(stats[mode].marks >= 3 && stats[mode].labels && stats[mode].valid, JSON.stringify(stats[mode]));
  }
  const snap = name => panel.screenshot({ path: join(out, width + "-" + name + ".png") });
  const upload = (name, buffer) => panel.locator('input[type="file"]').setInputFiles({
    name, mimeType: name.endsWith(".json") ? "application/json" : "text/csv", buffer: Buffer.from(buffer),
  });
  async function download(type, tag) {
    await panel.getByLabel("导出格式", { exact: true }).selectOption(type);
    const [file] = await Promise.all([page.waitForEvent("download"), button("导出").click()]);
    assert.ok(file.suggestedFilename().toLowerCase().endsWith("." + type));
    const name = width + "-" + tag + "." + type;
    const path = join(out, name);
    await file.saveAs(path);
    const bytes = readFileSync(path);
    downloads[name] = bytes.length;
    assert.ok(bytes.length);
    return bytes;
  }
  // A guest function is not a data source; reject it without a request.
  await reply("invalid", 'root = Col([v])\nv = Science("拒绝","line",fetch("https://invalid.example/rejected"))');
  await page.locator('[data-case="invalid"] [data-openui-fallback]').waitFor();
  assert.equal(await panel.count(), 0);

  await show("vlbi", example("vlbi"));
  await snap("vlbi");
  const reading = panel.locator("[data-reading]");
  const angle = panel.locator('input[type="range"]').nth(1);
  const initial = await reading.innerText();
  assert.equal(await angle.inputValue(), "60");
  await angle.fill("90");
  await until(old => document.querySelector("[data-reading]")?.innerText !== old, initial);
  const perpendicular = await reading.innerText();
  assert.match(initial, /1667\.82\s*μs.*866\.03\s*km/);
  assert.match(perpendicular, /\b0\.00\s*μs.*1000\.00\s*km/);
  const state = await download("json", "vlbi");
  JSON.parse(state.toString("utf8"));
  await button("复位").click();
  assert.equal(await angle.inputValue(), "60");
  assert.equal(await reading.innerText(), initial);
  await upload("vlbi.json", state);
  await until(() => document.querySelectorAll('[data-oui-science] input[type="range"]')[1]?.value === "90");
  assert.equal(await reading.innerText(), perpendicular);

  for (const mode of ["wave", "interference", "array", "heatmap", "contour", "vector", "orbit"]) {
    await show(mode);
    if (["array", "heatmap", "contour", "vector"].includes(mode)) await snap(mode);
  }
  await show("surface", example("surface"));
  const pose = () => panel.evaluate(el => [el.dataset.yaw, el.dataset.pitch].map(Number));
  const before = await pose();
  await picture.scrollIntoViewIfNeeded();
  const box = await picture.boundingBox();
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  if (touch) {
    const cdp = await context.newCDPSession(page);
    for (const [type, dx, dy] of [["touchStart", 0, 0], ["touchMove", 22, -5], ["touchMove", 66, -28], ["touchEnd"]]) {
      await cdp.send("Input.dispatchTouchEvent", { type, touchPoints: dx === undefined ? [] : [{ x: x + dx, y: y + dy }] });
    }
    await cdp.detach();
  } else {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 66, y - 28, { steps: 4 });
    await page.mouse.up();
  }
  await until(([a, b]) => {
    const { yaw, pitch } = document.querySelector("[data-oui-science]").dataset;
    return Number.isFinite(+yaw) && Number.isFinite(+pitch) && +yaw !== a && +pitch !== b;
  }, before);
  const after = await pose();
  await snap("surface");
  await button("复位").click();
  assert.deepEqual(await pose(), before);

  await show("error", example("error"));
  await snap("error-bars");
  const svg = (await download("svg", "bars")).toString();
  assert.match(svg, /<svg\b/);
  assert.match(svg, /<text\b/);
  assert.match(svg, /<path\b/);
  assert.doesNotMatch(svg, /<script|<foreignObject|javascript:|NaN|Infinity/i);
  const png = await download("png", "bars");
  assert.equal(png.subarray(1, 4).toString(), "PNG");
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [2700, 1620]);
  const pdf = await download("pdf", "bars");
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  assert.ok(/\/Type\s*\/Page\b/.test(pdf.toString("latin1")) && pdf.includes(Buffer.from("%%EOF")));
  const slide = unzipSync(new Uint8Array(await download("pptx", "bars")));
  assert.ok(slide["[Content_Types].xml"] && slide["ppt/presentation.xml"]);
  const xml = strFromU8(slide["ppt/slides/slide1.xml"]);
  const shapes = (xml.match(/<p:sp>/g) ?? []).length;
  assert.ok(shapes > 6 && xml.includes("<a:t>") && xml.includes("<a:custGeom>"), "expected editable text and geometry");
  assert.doesNotMatch(xml, /<p:pic\b|<a:blip\b/);

  await show("scatter");
  await show("line");
  // Synthetic data, t in seconds; one unit-amplitude tone at 2 Hz sampled at 8 Hz.
  const rows = Array.from({ length: 16 }, (_, k) => [k / 8, [0, 1, 0, -1][k % 4]]);
  const original = await picture.innerHTML();
  await upload("tone.csv", "t,V\r\n" + rows.map(r => r.join(",")).join("\r\n") + "\r\n");
  await until(old => document.querySelector("[data-science-plot]")?.innerHTML !== old, original);
  const source = await panel.locator("[data-source]").innerText();
  assert.ok(source.trim(), "missing source after CSV import");
  const csv = (await download("csv", "tone")).toString().trim().split(/\r?\n/);
  assert.deepEqual(csv.slice(1).map(row => row.split(",").map(n => Number(n.replaceAll('"', "")))), rows);
  const imported = await picture.innerHTML();
  await upload("invalid.csv", "t,V\n0,=1+2\n1,1");
  await panel.getByRole("alert").waitFor();
  assert.equal(await picture.innerHTML(), imported, "failed import replaced the last valid figure");
  await panel.getByLabel("图形类型", { exact: true }).selectOption("spectrum");
  await page.locator('[data-oui-science][data-mode="spectrum"] svg[data-science-plot]').waitFor();
  const spectrum = (await download("csv", "spectrum")).toString().trim().split(/\r?\n/).slice(1)
    .map(row => row.split(",").map(n => Number(n.replaceAll('"', ""))));
  const peak = spectrum.reduce((max, r) => r[1] > max[1] ? r : max);
  assert.equal(spectrum.length, 9);
  assert.ok(Math.abs(peak[0] - 2) < 1e-6 && Math.abs(peak[1] - 1) < 1e-6, JSON.stringify(peak));
  await snap("spectrum");
  stats.spectrum = { peak, rows: spectrum.length };
  // Independent Python -> UTF-8 file -> real browser -> persisted output.
  await upload("tones.csv", readFileSync(join(samples, "tones.csv")));
  await until(() => document.querySelector("[data-reading]")?.textContent.includes("N = 256"));
  const tone = (await download("csv", "python-fft")).toString().trim().split(/\r?\n/).slice(1)
    .map(row => row.split(",").map(Number));
  assert.ok(tone.length === 129 && Math.abs(tone[16][1] - 2) < 1e-7 && Math.abs(tone[42][1] - .5) < 1e-7);
  await upload("saddle.science.json", readFileSync(join(samples, "saddle.science.json")));
  await page.locator('[data-oui-science][data-mode="surface"]').waitFor();
  await snap("python-surface");
  const surface = JSON.parse((await download("json", "python-surface")).toString());
  assert.equal(surface.input.rows.length, 441);
  assert.ok(surface.input.rows.every(([x,y,z]) => Math.abs(z-x*x+y*y) < 1e-10));
  stats.python = { grid: surface.input.rows.length, peaks: [tone[16],tone[42]] };
  assert.deepEqual(errors, []);
  for (const name of ["OpenUiBlock", "MarkdownImpl", "appLazyViews"]) assert.ok(loaded.has(asset(name)));
  return { width, touch, stats, downloads, source, initial, perpendicular, before, after, shapes, errors };
}

mkdirSync(out, { recursive: true });
const samples = mkdtempSync(join(out, "samples-"));
execFileSync("python3", ["-B", fileURLToPath(new URL("./python/science_bridge.py", import.meta.url)), samples]);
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
