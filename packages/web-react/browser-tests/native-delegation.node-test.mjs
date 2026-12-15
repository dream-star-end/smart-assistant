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
      await page.goto(preview.url + "?pilot");
      const ultra = page.getByRole("checkbox", { name: "Ultra · 仅本次发送" });
      await ultra.check({ timeout: 5000 });
      await page.getByText("Ultra · 仅本次", { exact: true }).first().waitFor({ timeout: 5000 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      const submit = page.getByRole("button", { name: "本次发送", exact: true });
      await submit.click();
      await page.getByText("once/blocked · 写入偏好 0").waitFor({ timeout: 5000 });
      assert.equal(await ultra.count(), 0);
      await submit.click();
      await page.getByText("blocked/blocked · 写入偏好 0").waitFor({ timeout: 5000 });
      await page.clock.install();
      await page.reload();
      await ultra.check();
      await page.clock.fastForward(31000);
      await page.getByText("Ultra 已失效，请重新选择").waitFor({ timeout: 5000 });
      assert.equal(await ultra.count(), 0);
      await submit.click();
      await page.getByText("blocked/blocked · 写入偏好 0").waitFor({ timeout: 5000 });
      await page.reload();
      assert.equal(await ultra.isChecked(), false);
      await ultra.check();
      await page.getByText("换模型", { exact: true }).click();
      await page.getByText("Ultra 已失效，请重新选择").waitFor({ timeout: 5000 });
      await page.getByText("换模型", { exact: true }).click();
      await submit.click();
      await page.getByText("blocked/blocked · 写入偏好 0").waitFor({ timeout: 5000 });
      for (const hash of ["#absent", "#advisor", "#fast"]) {
        await page.goto(preview.url + "?pilot" + hash);
        await page.reload();
        await submit.waitFor({ timeout: 5000 });
        assert.equal(await ultra.count(), 0);
      }
      await page.close();
    }
  } finally {
    await browser?.close();
    await preview?.close();
    rmSync(assetDir, { recursive: true, force: true });
  }
});
