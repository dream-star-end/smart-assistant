import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { chromium } from "playwright-core";
import { resolveBrowserExecutable } from "../../../scripts/lib/resolve-browser.mjs";
import { buildHarnessPage, serveHarnessPage } from "./harness-page.mjs";

test("native task replay at 390 and 1280: two slots, no duplicate controls or invented completion", { timeout: 180000 }, async () => {
  const assetDir = mkdtempSync(join(tmpdir(), "native-delegation-"));
  let browser, preview;
  try {
    await buildHarnessPage({ harness: "native-delegation-harness.tsx", assetDir });
    preview = await serveHarnessPage(assetDir);
    browser = await chromium.launch({ executablePath: resolveBrowserExecutable(), headless: true, args: ["--no-sandbox"] });
    for (const width of [390, 1280]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      await page.goto(preview.url);
      await page.getByText("执行中", { exact: true }).waitFor();
      const slots = page.getByRole("listitem");
      assert.equal(await slots.count(), 2);
      assert.equal(await page.getByRole("button").count(), 1);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.reload();
      const button = page.getByRole("button", { name: /结果待确认/ });
      await button.click();
      await page.getByText("已完成", { exact: true }).waitFor();
      assert.equal(await slots.count(), 2);
      assert.match(await slots.last().innerText(), /结果待确认/);
      assert.equal(await page.getByText("执行中", { exact: true }).count(), 0);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.close();
    }
  } finally {
    await browser?.close();
    await preview?.close();
    rmSync(assetDir, { recursive: true, force: true });
  }
});
