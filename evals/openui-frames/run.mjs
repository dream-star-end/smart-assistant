import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: {
  worktree: { type: "string" }, out: { type: "string" },
  samples: { type: "string", default: "30" }, warmup: { type: "string", default: "3" },
} });
const samples = Number(values.samples), warmup = Number(values.warmup);
assert.ok(Number.isSafeInteger(samples) && samples > 0, "--samples must be a positive integer");
assert.ok(Number.isSafeInteger(warmup) && warmup >= 0, "--warmup must be a non-negative integer");
const worktree = await realpath(values.worktree ?? fileURLToPath(new URL("../../", import.meta.url)));
const require = createRequire(resolve(worktree, "package.json"));
const esbuild = require("esbuild");
const { chromium } = require("playwright-core");
const source = await readFile(new URL("page.tsx", import.meta.url), "utf8");
const { outputFiles } = await esbuild.build({
  stdin: { contents: source, sourcefile: "openui-frames-page.tsx", loader: "tsx",
    resolveDir: resolve(worktree, "packages/web-react") },
  bundle: true, write: false, outfile: "bench.js", minify: true, jsx: "automatic",
  platform: "browser", define: { "process.env.NODE_ENV": '"production"' },
});
const script = outputFiles.find(file => file.path.endsWith(".js")).text;
const css = outputFiles.find(file => file.path.endsWith(".css"))?.text ?? "";

const executablePath = "/usr/bin/google-chrome";
const browser = await chromium.launch({ executablePath, headless: true, args: [
  "--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND",
] });
try {
  const viewport = { width: 1024, height: 768 };
  const context = await browser.newContext({ viewport, offline: true, serviceWorkers: "block" });
  const requests = [];
  await context.route("**/*", route => { requests.push(route.request().url()); return route.abort(); });
  const page = await context.newPage();
  page.setDefaultTimeout(5_000);
  const pageErrors = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  await page.setContent('<main id="bench"></main>');
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: script });
  const control = page.getByRole("slider", { name: "人数" });
  const results = [];
  for (let i = 0; i < warmup + samples; i++) {
    try {
      await page.evaluate(() => window.openUiBench.mount());
      await control.press("ArrowRight");
      const value = await page.evaluate(() => window.openUiBench.append());
      await control.press("ArrowRight");
      const result = await page.evaluate(qty => window.openUiBench.finish(qty), value);
      if (i >= warmup) results.push(result);
      await page.evaluate(() => window.openUiBench.unmount());
    } catch (error) {
      throw new Error(`Trial ${i + 1} failed: ${error.message}`, { cause: error });
    }
  }
  assert.deepEqual(pageErrors, [], "browser exceptions");
  assert.deepEqual(requests, [], "the benchmark must not make any network requests");

  function percentiles(key) {
    const ordered = results.map(row => row[key]).sort((a, b) => a - b);
    assert.ok(ordered.every(Number.isFinite), `missing or invalid timing: ${key}`);
    const nearest = p => Number(ordered[Math.ceil(p * ordered.length) - 1].toFixed(3));
    return { p50: nearest(0.5), p95: nearest(0.95) };
  }
  const identityKeys = ["sliderReplacements", "chartReplacements", "sliderMissingSnapshots", "chartMissingSnapshots"];
  const report = {
    benchmark: "openui-frames-v1",
    worktree, capturedAt: new Date().toISOString(), chrome: browser.version(), executablePath,
    esbuild: esbuild.version, platform: process.platform, arch: process.arch, viewport,
    harnessSha256: createHash("sha256").update(source).digest("hex"), samples, warmup,
    networkRequests: requests.length,
    timingsMs: Object.fromEntries([
      "firstControlMs", "syncRenderTotalMs", "inputToChartDomMs", "inputToNextFrameMs",
    ].map(key => [key, percentiles(key)])),
    behavior: {
      trialsHoldingEarlyEditAcrossAppends: results.filter(row => row.editedValueHeld).length,
      trialsHoldingChartEditThroughFinal: results.filter(row => row.finalValueHeld).length,
      ...Object.fromEntries(identityKeys.map(key => [key, results.reduce((sum, row) => sum + row[key], 0)])),
    },
    results,
  };
  const json = JSON.stringify(report, null, 2) + "\n";
  if (values.out) await writeFile(resolve(values.out), json);
  else process.stdout.write(json);
} finally {
  await browser.close();
}
