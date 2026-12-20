// Manual observation of release components. No model calls; no CI or deploy hooks.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import { resolveBrowserExecutable } from "../../scripts/lib/resolve-browser.mjs";

const out = resolve(process.argv[2]);
const cases = [[60, 15, 30, 45, 75], [180, 120, 210, 220, 240], [500, 50, 250, 300, 1000], [5, 1, 2, 8, 9]];
const results = [];
const issues = [];
const browser = await chromium.launch({ headless: true, executablePath: resolveBrowserExecutable() });

// Read actual browser text boxes, not the renderer's width heuristic. Test
// the moving point and both guide strokes, excluding any label leader.
function observe(panel, scene) {
  const svg = panel.querySelector("[data-oui-diagram] svg");
  const labels = [...svg?.querySelectorAll("text") ?? []].map(t => t.getBBox());
  const lines = [...svg?.querySelectorAll("line") ?? []];
  const points = [...svg?.querySelectorAll("circle") ?? []];
  const x = el => el.cx.baseVal.value;
  const clipped = labels.some(b => b.x < 0 || b.y < 0 || b.x + b.width > 320 || b.y + b.height > 200);
  const clashes = labels.filter((b, i) => labels.slice(0, i).some(a =>
    b.x < a.x + a.width && a.x < b.x + b.width && b.y < a.y + a.height && a.y < b.y + b.height));
  const ink = labels.filter(b => {
    const inside = (px, py, r = 0) => px >= b.x - r && px <= b.x + b.width + r && py >= b.y - r && py <= b.y + b.height + r;
    if (points.some(p => inside(x(p), p.cy.baseVal.value, p.r.baseVal.value))) return true;
    return lines.some(l => {
      const n = Math.ceil(l.getTotalLength());
      for (let j = 0; j <= n; j++) {
        const p = l.getPointAtLength(j);
        if (inside(p.x, p.y)) return true;
      }
      return false;
    });
  });
  const value = Number(panel.querySelector("input").value);
  const doc = document.documentElement;
  const state = {
    value, clipped, clashes: clashes.length, ink: ink.length, labels: labels.length,
    overflow: Math.max(doc.scrollWidth - doc.clientWidth, ...[panel, ...panel.querySelectorAll("figure,[data-oui-outcome]")]
      .map(el => el.scrollWidth - el.clientWidth)),
    text: panel.innerText.replace(/[\s,]/g, ""),
    height: Math.round(panel.getBoundingClientRect().height),
    key: panel.querySelector("[data-oui-outcome]")?.innerText.replace(/[\s,]/g, ""),
  };
  if (scene === 0) {
    state.landing = x(points.at(-1));
    const curve = svg.querySelector('path[d*="Q"]');
    if (curve) {
      // Test against the physical trajectory at 81 arc-length samples.
      const rad = value * Math.PI / 180;
      const errors = [];
      for (let i = 0; i <= 80; i++) {
        const p = curve.getPointAtLength(curve.getTotalLength() * i / 80);
        const t = (p.x - 26) / (26 * 10 * Math.cos(rad));
        errors.push(Math.abs(p.y - (160 - 26 * (10 * Math.sin(rad) * t - 5 * t * t))));
      }
      state.deviation = Math.max(...errors);
    }
  } else if (scene === 1) {
    const [desk, cabinet] = svg.querySelectorAll("rect");
    state.gap = cabinet.x.baseVal.value - desk.x.baseVal.value - desk.width.baseVal.value;
  } else if (scene === 3) state.probe = x(points[0]);
  return state;
}

function verify(s, scene, v, after) {
  assert.equal(s.value, v);
  assert.equal(s.overflow, 0);
  assert.ok(!s.clipped && !s.clashes);
  if (scene !== 2) assert.ok(s.labels >= 3);
  if (after && scene !== 3) assert.ok(s.key);
  if (scene === 0) {
    const r = 10 * Math.sin(v * Math.PI / 90);
    assert.ok(Math.abs(s.landing - (26 + r * 26)) < 0.01);
    assert.ok(s.text.includes(Number(r.toFixed(2)) + "米"));
    if (after) {
      assert.ok(s.deviation < 0.05, String(s.deviation));
      assert.ok(s.key.includes(r < 8.4 ? "未到达" : r > 8.9 ? "飞过了" : "命中目标"));
    }
  } else if (scene === 1) {
    assert.equal(s.gap, (300 - v) * 0.75);
    assert.ok(s.text.includes((300 - v) + "cm"));
    if (after) assert.ok(s.key.includes(v > 210 ? "还差" : v === 210 ? "正好" : "还可加宽"));
  } else if (scene === 2) {
    assert.ok(s.text.includes((60 * v - 15000) + "元"));
    if (after) assert.ok(s.key.includes(v < 250 ? "还需" : v === 250 ? "刚好" : "超过"));
  } else {
    assert.equal(s.probe, 40 + 24 * v);
    // The previous renderer is a deliberate positive control for collisions.
    if (after) assert.equal(s.ink, 0);
    else assert.ok(s.ink > 0);
  }
}

try {
  const page = await browser.newPage();
  page.on("pageerror", error => issues.push(error.message));
  page.on("request", req => { if (/^https?:/.test(req.url())) issues.push("external request"); });
  page.setDefaultTimeout(12000);
  await page.goto(pathToFileURL(join(out, "lab.html")).href);
  const panel = page.locator(".oc-oui");
  const slider = panel.locator("input[type=range]");
  for (const width of [360, 960]) {
    await page.setViewportSize({ width, height: 1000 });
    for (const dark of [false, true]) {
      if (dark !== await page.evaluate(() => document.documentElement.classList.contains("dark"))) await page.locator("header button").click();
      assert.equal(await page.evaluate(() => document.documentElement.classList.contains("dark")), dark);
      for (const [scene, values] of cases.entries()) {
        await page.locator("nav button").nth(scene).click();
        for (const after of [false, true]) {
          await page.locator(".switch button").nth(Number(after)).click();
          const file = [scene, after ? "v6" : "v5", width, dark ? "dark" : "light"].join("-");
          assert.equal(Number(await slider.inputValue()), values[0]);
          await panel.screenshot({ path: join(out, file + ".png") });
          for (const v of values) {
            await slider.evaluate((el, next) => {
              el.focus();
              Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, next);
              el.dispatchEvent(new Event("input", { bubbles: true }));
              return new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r())));
            }, v);
            const state = await panel.evaluate(observe, scene);
            results.push({ scene, after, width, dark, ...state });
            assert.ok(await slider.evaluate(el => el === document.activeElement));
            verify(state, scene, v, after);
          }
          await panel.getByRole("button", { name: "恢复默认值" }).click();
          assert.equal(Number(await slider.inputValue()), values[0]);
        }
      }
    }
  }
  assert.deepEqual(issues, []);
  assert.equal(results.length, 160);
  console.log("checked", results.length, "states; resets", results.length / 5);
  for (const after of [false, true]) {
    const stress = results.filter(r => r.after === after && r.scene === 3);
    console.log({ after, frames: stress.length, ink: stress.reduce((n, r) => n + r.ink, 0),
      labels: stress.reduce((n, r) => n + r.labels, 0) });
  }
} finally {
  writeFileSync(join(out, "results.json"), JSON.stringify({ results, issues }, null, 2));
  await browser.close();
}
