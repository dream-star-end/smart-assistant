// Local, manually invoked. No model calls, credentials or user transcripts.
import { strict as assert } from "node:assert";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBrowserExecutable } from "../../scripts/lib/resolve-browser.mjs";
import { buildHarnessPage, serveHarnessPage } from "../../packages/web-react/browser-tests/harness-page.mjs";

const { chromium } = createRequire(import.meta.url)("playwright-core");
const here = fileURLToPath(new URL("./", import.meta.url));
const web = resolve(here, "../../packages/web-react/browser-tests");
const out = resolve(process.argv[2] ?? "visual-results");
const rows = JSON.parse(readFileSync(process.argv[3] ?? join(here, "samples.json"), "utf8"));
const dir = mkdtempSync(join(tmpdir(), "oc-visuals-"));
const results = [];
mkdirSync(out, { recursive: true });
let server, browser;

async function exercise(panel, id) {
  if (id === "mix") {
    const people = panel.locator("input[type=range]");
    const total = panel.locator(".oc-oui-v-key").first();
    assert.equal(await people.inputValue(), "3");
    assert.equal(await total.innerText(), "210元");
    const meal = panel.getByRole("button", { name: /餐/ });
    await meal.tap();
    const center = panel.locator("figure output");
    assert.match(await center.innerText(), /42\.9%/);
    await people.press("ArrowRight");
    assert.equal(await total.innerText(), "240元");
    assert.match(await center.innerText(), /50%/);
  } else if (id === "cost") {
    const graph = panel.getByRole("slider");
    const diff = panel.locator(".oc-oui-v-block").filter({ hasText: /差额/ }).locator(".oc-oui-v-key");
    const verify = async (i, a, b, gap) => {
      assert.equal(await graph.getAttribute("aria-valuenow"), String(i));
      const actual = await graph.getAttribute("aria-valuetext");
      assert.ok(actual.includes("甲 " + a + "元") && actual.includes("乙 " + b + "元"), actual);
      assert.equal(await diff.innerText(), gap + "元");
    };
    const initial = await diff.innerText();
    assert.match(initial, /^-?20元$/);
    const sign = initial.startsWith("-") ? -1 : 1;
    await verify(1, 20, 40, sign * 20);
    await graph.tap();
    await verify(3, 60, 60, 0);
    await graph.press("End");
    await verify(5, 100, 80, sign * -20);
    await graph.press("ArrowLeft");
    await verify(4, 80, 70, sign * -10);
  } else {
    const value = () => panel.getByRole("meter").getAttribute("aria-valuetext");
    assert.equal(await value(), "40升 / 100升");
    await panel.getByRole("button", { name: "下一步" }).tap();
    assert.equal(await value(), "70升 / 100升");
    const step = panel.locator('[aria-current="step"]');
    await step.press("End");
    assert.equal(await value(), "50升 / 100升");
    assert.ok(await panel.getByRole("button", { name: "下一步" }).isDisabled());
  }
}

try {
  await buildHarnessPage({
    harness: relative(web, resolve(here, "../intelligent-ui/probe.tsx")), assetDir: dir,
    plugins: [{ name: "styles", setup(api) {
      api.onLoad({ filter: /[\\/](?:styles[\\/]prose|components[\\/]iui[\\/].+)\.css$/ }, ({ path }) =>
        ({ contents: readFileSync(path, "utf8"), loader: "css" }));
    } }],
  });
  appendFileSync(join(dir, "styles.css"), readFileSync(join(dir, "app.css")));
  server = await serveHarnessPage(dir);
  browser = await chromium.launch({ executablePath: resolveBrowserExecutable(), headless: true });
  const page = await browser.newPage({ hasTouch: true, reducedMotion: "reduce" });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(5000);
  await page.route("**/*", route => new URL(route.request().url()).origin === new URL(server.url).origin
    ? route.continue() : route.abort());
  await page.goto(server.url);
  await page.waitForFunction(() => typeof window.setAnswer === "function");
  const panel = page.locator(".oc-oui");
  for (const [n, { model, raw }] of rows.entries()) {
    const parts = Object.fromEntries([...raw.matchAll(/^@@(\w+)\s+([\s\S]*?)(?=^@@|(?![\s\S]))/gm)].map(m => [m[1], m[2].trim()]));
    results.push({ model, id: "plain", ok: /^.*30\s*升.*$/.test(parts.plain ?? "") && !parts.plain.includes("```") });
    for (const id of ["mix", "cost", "steps"]) {
      const code = /^```openui\s*\n([\s\S]*?)\n```$/m.exec(parts[id] ?? "")?.[1];
      for (const [width, theme] of [[320, "light"], [375, "dark"], [760, "light"], [760, "dark"]]) {
        const record = { model, id, width, theme, ok: false };
        results.push(record);
        errors.length = 0;
        try {
          assert.ok(code, "missing OpenUI fence");
          await page.setViewportSize({ width, height: 920 });
          await page.evaluate(async ([source, dark]) => {
            document.documentElement.classList.toggle("dark", dark);
            await window.setAnswer("", false);
            await window.setAnswer(source, false);
          }, [code, theme === "dark"]);
          await panel.waitFor();
          await exercise(panel, id);
          const geometry = await panel.evaluate(el => {
            const doc = document.documentElement;
            const bounds = el.getBoundingClientRect();
            const widgets = [...el.querySelectorAll("button,input,[role=slider]")];
            return {
              overflow: Math.max(doc.scrollWidth - doc.clientWidth, el.scrollWidth - el.clientWidth, -bounds.left, bounds.right - doc.clientWidth),
              height: Math.round(bounds.height),
              minControl: Math.min(...widgets.map(b => b.getBoundingClientRect().height)),
            };
          });
          Object.assign(record, geometry);
          await panel.screenshot({ path: join(out, n + "-" + id + "-" + width + "-" + theme + ".png") });
          assert.ok(geometry.overflow <= 1, "horizontal overflow");
          if (width < 640) assert.ok(geometry.minControl >= 44, "mobile control too small");
          assert.deepEqual(errors, []);
          record.ok = true;
        } catch (e) {
          record.error = e.message.slice(0, 256);
          console.log(record);
        }
      }
    }
  }
  writeFileSync(join(out, "report.json"), JSON.stringify(results, null, 2) + "\n");
  console.log(results.filter(r => r.ok).length, "/", results.length, "observations");
} finally {
  await browser?.close();
  await server?.close();
  rmSync(dir, { recursive: true, force: true });
}
