// npm run build:web-react && node evals/openui-studio/replay.mjs <output directory>
// Only the shell and example replies are synthetic. Load the actual Vite/worker chunks.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { resolveBrowserExecutable } from "../../scripts/lib/resolve-browser.mjs";

const out = resolve(process.argv[2] || "studio-results");
mkdirSync(out, { recursive: true });
const assets = fileURLToPath(new URL("../../packages/web-react/dist/assets/", import.meta.url));
const types = { ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".wasm": "application/wasm" };
const files = readdirSync(assets).filter(name => Object.hasOwn(types, extname(name)));
function chunk(name, type = ".js") {
  const matches = files.filter(f => f.startsWith(name + "-") && f.endsWith(type));
  assert.equal(matches.length, 1, "Expected one current production chunk for " + name);
  return "/assets/" + matches[0];
}
const entry = { react: chunk("react-vendor"), views: chunk("appLazyViews"), md: chunk("MarkdownImpl") };
const html = '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><link rel="stylesheet" href="' +
  chunk("styles", ".css") + '"><body class="bg-bg"><div id="root" style="overflow:auto"></div>';
const routes = new Map(files.map(name => ["/assets/" + name, name]));
const server = createServer((req, res) => {
  if (req.url === "/") return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
  const file = routes.get(req.url);
  if (!file) return res.writeHead(404).end();
  res.writeHead(200, { "Content-Type": types[extname(file)] }).end(readFileSync(join(assets, file)));
});
const sample = name => readFileSync(new URL("./" + name + ".openui", import.meta.url), "utf8").trim();
const results = [];
const browser = await chromium.launch({ executablePath: resolveBrowserExecutable(), headless: true });
try {
  await new Promise((ok, fail) => server.on("error", fail).listen(0, "127.0.0.1", ok));
  const origin = "http://127.0.0.1:" + server.address().port;
  for (const width of [960, 360]) {
    // Use a fresh loopback origin with only the files above. Playwright's
    // "block" option injects a navigator.serviceWorker read into *every*
    // frame, which itself raises SecurityError in an opaque sandbox.
    const context = await browser.newContext({ viewport: { width, height: 960 }, hasTouch: width < 500 });
    const errors = [], workers = [];
    const verifyLab = async () => {
      const fault = await page.locator("[data-lab-failure],[data-lab-error]").first().textContent({ timeout: 300 }).catch(() => null);
      if (fault) throw new Error("Unexpected lab stop: " + fault);
    };
    await context.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin === origin && (url.pathname === "/" || routes.has(url.pathname))) return route.continue();
      errors.push("unexpected request " + url.origin + url.pathname);
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(20000);
    page.on("pageerror", e => errors.push(e.message));
    page.on("worker", w => workers.push(w.url()));
    await page.goto(origin);
    await page.evaluate(async ({ react, views, md }) => {
      // Rolldown shortens export names. Discover the vendor factories by capability.
      const parts = Object.values(await import(react)).map(part => typeof part === "function" ? part() : part);
      const { createRoot } = parts.find(part => part?.createRoot);
      const { jsx } = parts.find(part => part?.jsx);
      await import(views);
      const { default: Markdown } = await import(md);
      const root = createRoot(document.getElementById("root"));
      window.renderReply = (code, key) => root.render(jsx("main", {
        className: "mx-auto max-w-3xl p-3 text-fg", "data-case": key,
        children: jsx(Markdown, { children: "\x60\x60\x60openui\n" + code + "\n\x60\x60\x60" }),
      }, key));
    }, entry);
    const button = name => page.getByRole("button", { name, exact: true });
    const show = async (key, code = sample(key)) => {
      await page.evaluate(([source, id]) => window.renderReply(source, id), [code, key]);
      const panel = page.locator('[data-case="' + key + '"] [data-iui=openui]');
      await panel.waitFor();
      return panel;
    };
    const snap = async (panel, key) => {
      assert.equal(await panel.evaluate(el => el.scrollWidth - el.clientWidth), 0, key + " overflow");
      await panel.screenshot({ path: join(out, width + "-" + key + ".png") });
    };
    const sheet = await show("sheet");
    const frame = page.frameLocator("iframe");
    await frame.locator("svg path").waitFor();
    assert.equal(await page.locator("iframe").getAttribute("sandbox"), "");
    assert.match(await frame.locator(".sky").evaluate(e => getComputedStyle(e).backgroundImage), /linear-gradient/);
    await button("播放动效").click();
    await frame.locator("svg path").waitFor();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await sheet.getByText("已减少动态效果").waitFor();
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await snap(sheet, "sheet");
    await button("编辑与复用").click();
    const editor = page.getByLabel("实验源码", { exact: true });
    await editor.fill(sample("sheet").replace("晨光", "夕照"));
    await button("应用修改").click();
    await frame.getByText("夕照", { exact: true }).waitFor();
    await button("撤销").click();
    await frame.getByText("晨光", { exact: true }).waitFor();
    const download = page.waitForEvent("download");
    await button("保存文件").click();
    const file = await download;
    assert.match(readFileSync(await file.path(), "utf8"), /晨光/);
    await page.getByLabel("选择实验文件").setInputFiles({
      name: "fixture.openui", mimeType: "text/plain", buffer: Buffer.from(sample("sheet").replace("晨光", "晚霞")),
    });
    await page.waitForFunction(() => document.querySelector("textarea")?.value.includes("晚霞"));
    assert.equal(await frame.getByText("晨光", { exact: true }).count(), 1, "import is a draft, not automatic execution");
    await show("external", sample("sheet").replace("晨光", "<img src='https://outside.invalid/pixel'/>"));
    await page.locator("[data-sheet-fallback]").waitFor();
    assert.equal(await page.locator("iframe").count(), 0);
    const dawn = await show("tides");
    await frame.locator("circle").waitFor();
    await snap(dawn, "tides");
    const canvas = await show("canvas");
    await button("启动实验").waitFor();
    assert.equal(workers.length, 0, "no guest VM before user activation");
    await button("启动实验").click();
    const pixels = page.locator("canvas");
    await page.locator('[data-lab-surface="canvas"]').waitFor();
    assert.ok(workers.length > 0, "JavaScript must use a worker");
    const initial = await pixels.evaluate(el => el.toDataURL());
    await page.getByRole("slider", { name: "振幅" }).fill("30");
    await page.waitForFunction(data => document.querySelector("canvas")?.toDataURL() !== data, initial);
    const before = await pixels.evaluate(el => el.toDataURL());
    await button("播放").click();
    await page.waitForFunction(data => {
      const el = document.querySelector("canvas");
      const progress = document.querySelector("[data-oui-timeline] input");
      return !!document.querySelector("[data-lab-failure],[data-lab-error]") ||
        (progress?.valueAsNumber > 50 && el && el.toDataURL() !== data);
    }, before);
    await verifyLab();
    await button("暂停").click();
    await verifyLab();
    await snap(canvas, "canvas");
    // A local edit must revoke execution even if the replacement is another Lab.
    await button("编辑与复用").click();
    await button("写入当前参数").click();
    assert.match(await editor.inputValue(), /\$y = 30/);
    await editor.fill(sample("canvas").replace("波形叠加", "新波形"));
    await button("应用修改").click();
    await canvas.getByText("新波形", { exact: true }).waitFor();
    await button("启动实验").waitFor();
    assert.equal(await canvas.locator("canvas").count(), 0);
    const space = await show("orrery");
    await button("启动实验").click();
    const orbit = page.locator('[data-lab-surface="three"], [data-lab-surface="projection"]');
    await orbit.waitFor();
    await page.waitForFunction(() => {
      const label = document.querySelector("[data-lab-surface]")?.dataset.labSurface;
      return label === "three" || label === "projection";
    });
    const backend = await orbit.getAttribute("data-lab-surface");
    const yaw = await orbit.getAttribute("data-yaw");
    await page.getByRole("slider", { name: "实验时间进度" }).fill("250");
    await orbit.scrollIntoViewIfNeeded();
    const box = await orbit.boundingBox();
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    if (width < 500) {
      const cdp = await context.newCDPSession(page);
      for (const [type, dx] of [["touchStart", 0], ["touchMove", 24], ["touchMove", 62], ["touchEnd", null]]) {
        await cdp.send("Input.dispatchTouchEvent", { type, touchPoints: dx === null ? [] : [{ x: x + dx, y }] });
      }
    } else {
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 66, y - 20, { steps: 4 });
      await page.mouse.up();
    }
    assert.notEqual(await orbit.getAttribute("data-yaw"), yaw);
    await snap(space, backend);
    await button("停止实验").click();
    await show("three");
    await button("启动实验").click();
    await orbit.waitFor();
    await button("停止实验").click();
    for (const [key, script] of [["network", "()=>fetch('https://outside.invalid/')"], ["bad-mark", "()=>[['ball',1,2,3,99,'#112233']]"], ["loop", "()=>{while(true){}}"]]) {
      await show(key, 'root = Col([lab])\nlab = Lab("隔离边界","canvas","' + script + '",[1],6000)');
      await button("启动实验").click();
      await page.locator("[data-lab-failure]").waitFor();
    }
    await show("recovery", sample("sheet"));
    await frame.locator("svg path").waitFor();
    assert.equal(context.serviceWorkers().length, 0);
    assert.deepEqual(errors, []);
    const result = { width, backend, workers: workers.length, errors };
    results.push(result);
    console.log("verified", result);
    await context.close();
  }
  writeFileSync(join(out, "results.json"), JSON.stringify(results, null, 2));
} finally {
  await browser.close();
  server.close();
}
