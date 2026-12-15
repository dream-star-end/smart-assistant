// Optional offline acceptance. Invoke from repo root with the three arguments
// to verify-codex-ultra-isolated.sh. No public WS or model request is needed.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { chromium } from "playwright-core";
import { resolveBrowserExecutable } from "../../../scripts/lib/resolve-browser.mjs";
import { buildHarnessPage, serveHarnessPage } from "./harness-page.mjs";

assert.equal(process.argv.length, 5);
const assetDir = mkdtempSync(join(tmpdir(), "ultra-bridge-"));
let browser, preview, worker;
try {
  await buildHarnessPage({ harness: "native-delegation-harness.tsx", assetDir });
  preview = await serveHarnessPage(assetDir);
  browser = await chromium.launch({ executablePath: resolveBrowserExecutable(), headless: true, args: ["--no-sandbox"] });
  worker = spawn("bash", ["scripts/verify-codex-ultra-isolated.sh", ...process.argv.slice(2), "browser"],
    { stdio: ["pipe", "pipe", "inherit"] });
  const exit = once(worker, "exit");
  const outputs = createInterface({ input: worker.stdout });
  const models = [], results = [];
  for await (const line of outputs) {
    if (line.startsWith("MANAGED_RUNNER_OK ")) results.push(line);
    if (!line.startsWith("ULTRA_OFFER ")) continue;
    const offer = JSON.parse(line.slice(12));
    const width = models.length ? 390 : 1280;
    models.push(offer.model);
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.setDefaultTimeout(6000);
    page.on("pageerror", error => console.error(error.message));
    await page.route("**/*", route => route.request().url().startsWith(preview.url) ? route.continue() : route.abort());
    await page.addInitScript(value => { window.isolatedOffer = value; }, offer);
    await page.goto(preview.url + "?pilot");
    await page.getByRole("button", { name: "选择对话模型", exact: true }).click();
    await page.getByRole("checkbox", { name: "Ultra · 仅本次发送" }).check();
    await page.keyboard.press("Escape");
    await page.getByText("Ultra 仅本次", { exact: true }).waitFor();
    const submit = page.getByRole("button", { name: "本次发送", exact: true });
    await submit.click();
    await page.getByText("once/blocked · 写入偏好 0").waitFor();
    const value = await page.locator("output[data-decision]").getAttribute("data-decision");
    assert.deepEqual(JSON.parse(value), { kind: "once", id: offer.id });
    await submit.click();
    await page.getByText("blocked/blocked · 写入偏好 0").waitFor();
    worker.stdin.write(value + "\n");
    console.log("BROWSER_DECISION", width, offer.model);
    await page.close();
  }
  assert.equal((await exit)[0], 0);
  assert.deepEqual(models, ["gpt-6.3-astra", "gpt-6.2-sol"]);
  assert.deepEqual(results, models.map(model => "MANAGED_RUNNER_OK " + model + " pair 2 ultra"));
  console.log("BROWSER_TO_RUNNER_OK", results.length);
} finally {
  worker?.stdin.end();
  await browser?.close();
  await preview?.close();
  rmSync(assetDir, { recursive: true, force: true });
}
