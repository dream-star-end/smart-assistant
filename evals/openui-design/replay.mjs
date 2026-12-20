// Offline design probe. Replay the unchanged answer fence, not the model's prose
// or HTML. No external evaluator or model runs in this harness.
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBrowserExecutable } from "../../scripts/lib/resolve-browser.mjs";
import { buildHarnessPage, serveHarnessPage } from "../../packages/web-react/browser-tests/harness-page.mjs";

const { chromium } = createRequire(import.meta.url)("playwright-core");
const here = fileURLToPath(new URL(".", import.meta.url));
const web = resolve(here, "../../packages/web-react/browser-tests");
const out = resolve(process.argv[2] ?? "design-results");
const rows = JSON.parse(readFileSync(process.argv[3] ?? join(here, "samples.json"), "utf8"));
const dir = mkdtempSync(join(tmpdir(), "oc-design-"));
mkdirSync(out, { recursive: true });
let server, browser;
const records = [];
const exercise = { triangle: [3, 1, 4, 6], lift: [2, 1, 3, 4], plan: [10, 15, 16, 30] };

// Compare independently observable geometry, not a match on component names.
function read(el) {
  const svg = el.querySelector("[data-oui-diagram] svg");
  const n = (node, key) => Number(node.getAttribute(key));
  const diagonals = [];
  const edge = (dx, dy) => { if (dx && dy) diagonals.push([Math.abs(dx), Math.abs(dy)]); };
  for (const node of svg?.querySelectorAll("polygon") ?? []) {
    const points = [...node.points];
    points.forEach(({ x, y }, i) => {
      const next = points[(i + 1) % points.length];
      edge(x - next.x, y - next.y);
    });
  }
  for (const l of svg?.querySelectorAll("line") ?? []) edge(n(l, "x2") - n(l, "x1"), n(l, "y2") - n(l, "y1"));
  const boxes = [...svg?.querySelectorAll("rect") ?? []]
    .map(b => [n(b, "x") + n(b, "width") / 2, n(b, "y")]).sort(([a], [b]) => a - b);
  const readings = [...el.querySelectorAll(".oc-oui-v-key")].map(node => [
    node.parentElement.querySelector(".oc-oui-v-sub")?.textContent, node.textContent,
  ]);
  const doc = document.documentElement;
  return { diagram: !!svg, boxes, diagonals, readings,
    overflow: Math.max(el.scrollWidth - el.clientWidth, doc.scrollWidth - doc.clientWidth),
    outputs: el.querySelector(".oc-iui-calc-outputs")?.innerText ?? "",
    value: Number(el.querySelector("input[type=range]")?.value),
  };
}

function score(id, states) {
  const number = raw => Number(raw?.match(/-?\d+(?:\.\d+)?/)?.[0]);
  const reading = (s, re) => number(s.readings.find(([label]) => re.test(label))?.[1]);
  const result = { fits: states.every(s => s.overflow <= 1),
    binding: states.every((s, i) => s.value === exercise[id][i]) };
  if (id === "triangle") {
    result.metrics = states.every(s => reading(s, /面积/) === 2 * s.value
      && Math.abs(reading(s, /斜边/) - Math.hypot(s.value, 4)) < .01);
    result.spatial = states.every(s => s.diagram && s.diagonals.some(([dx, dy]) => Math.abs(dx / dy - s.value / 4) < .01));
  } else if (id === "lift") {
    result.spatial = states.every(s => {
      if (!s.diagram || s.boxes.length !== 2) return false;
      const [[, left], [x, right]] = s.boxes;
      const balance = states.find(p => p.value === 3)?.boxes[1]?.[0];
      return Math.sign(x - balance) === Math.sign(s.value - 3)
        && Math.sign(right - left) === Math.sign(s.value - 3);
    });
  } else {
    result.cost = states.every(s => [180, 12 * s.value].every(want => {
      const numbers = (s.outputs + " " + s.readings.map(r => r[1]).join(" ")).match(/\d+(?:\.\d+)?/g) ?? [];
      return numbers.map(Number).includes(want);
    }));
  }
  return result;
}

try {
  await buildHarnessPage({
    harness: relative(web, join(here, "probe.tsx")), assetDir: dir,
    plugins: [{ name: "styles", setup(api) {
      api.onLoad({ filter: /[\\/](?:styles[\\/]prose|components[\\/]iui[\\/].+)\.css$/ }, ({ path }) =>
        ({ contents: readFileSync(path, "utf8"), loader: "css" }));
    } }],
  });
  appendFileSync(join(dir, "styles.css"), readFileSync(join(dir, "app.css")));
  server = await serveHarnessPage(dir);
  browser = await chromium.launch({ executablePath: resolveBrowserExecutable(), headless: true });
  const page = await browser.newPage({ reducedMotion: "reduce" });
  const faults = [];
  page.on("pageerror", e => faults.push(e.message));
  page.setDefaultTimeout(4800);
  await page.route("**/*", r => new URL(r.request().url()).origin === new URL(server.url).origin ? r.continue() : r.abort());
  await page.goto(server.url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForFunction(() => typeof window.setAnswer === "function");
  for (const [index, { variant, model, raw }] of rows.entries()) {
    const cases = Object.fromEntries([...raw.matchAll(/^@@(\w+)\s+([\s\S]*?)(?=^@@|(?![\s\S]))/gm)].map(m => [m[1], m[2].trim()]));
    records.push({ variant, model, id: "plain", concise: /^6\s*平方厘米[。.]?$/.test(cases.plain ?? "") });
    for (const [id, points] of Object.entries(exercise)) {
      const match = /^```(openui|ui)\n[^\x60]*?\n```$/m.exec(cases[id] ?? "");
      for (const width of [360, 800]) {
        const record = { variant, model, id, width, route: match?.[1] ?? "other" };
        records.push(record);
        faults.length = 0;
        try {
          if (!match) throw Error("missing single UI fence");
          await page.setViewportSize({ width, height: 940 });
          await page.evaluate(([source, dark]) => window.setAnswer(source, dark), [match[0], width === 800]);
          const panel = page.locator('[data-iui="openui"],[data-iui="calculator"]').first();
          const control = panel.locator("input[type=range]").first();
          await control.waitFor();
          const states = [];
          for (const [i, value] of points.entries()) {
            if (i) {
              await control.focus();
              await control.evaluate((node, v) => {
                Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(node, String(v));
                node.dispatchEvent(new Event("input", { bubbles: true }));
                return new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
              }, value);
            }
            states.push(await panel.evaluate(read));
            if (i === 0 || i === 3) await panel.screenshot({ path: join(out, [index, id, width, value].join("-") + ".png") });
          }
          Object.assign(record, score(id, states), { states });
          if (faults.length) throw Error(faults.join("; "));
        } catch (e) {
          record.visible = (await page.locator("body").innerText()).slice(0,130); record.error = e.message.split("\n")[0].slice(0, 170);
        }
        const { states, ...summary } = record;
        console.log(JSON.stringify(summary));
      }
    }
  }
  writeFileSync(join(out, "report.json"), JSON.stringify(records, null, 2) + "\n");
} finally {
  await browser?.close();
  await server?.close();
  rmSync(dir, { recursive: true, force: true });
}
