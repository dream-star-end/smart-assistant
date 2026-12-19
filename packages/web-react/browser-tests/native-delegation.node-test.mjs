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
      const ultra = page.getByRole("button", { name: "Ultra", exact: true });
      await ultra.click({ timeout: 5000 });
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
      await ultra.click();
      await page.clock.fastForward(31000);
      await page.getByText("Ultra 已失效，请重新选择").waitFor({ timeout: 5000 });
      assert.equal(await ultra.count(), 0);
      await submit.click();
      await page.getByText("blocked/blocked · 写入偏好 0").waitFor({ timeout: 5000 });
      await page.reload();
      assert.equal(await ultra.getAttribute("aria-pressed"), "false");
      await ultra.click();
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
      const handle = "3993da5a-26bb-4655-91d3-10c790d5ac85";
      await page.addInitScript(() => {
        window.isolatedOffer = { session: "s1", model: "gpt-6.3-astra" };
      });
      let checks = 0, confirmations = 0;
      await page.route("**/api/sessions/s1/codex-ultra", async route => {
        const { action } = route.request().postDataJSON();
        if (action === "authorize") {
          confirmations++;
          return route.fulfill({ status: 401, json: {} });
        }
        checks++;
        const expiresAt = await page.evaluate(() => Date.now() + 20000);
        return route.fulfill({ json: checks === 1 ? { state: "blocked", reason: "worker" }
          : { state: "offered", id: handle, expiresAt } });
      });
      const open = async () => {
        const prior = checks;
        await page.goto(preview.url + "?consent");
        await submit.waitFor();
        assert.equal(checks, prior, "closed picker must not preflight");
        await page.getByRole("button", { name: "选择对话模型", exact: true }).click();
        assert.equal(await page.getByRole("button", { name: /检查 Ultra 授权/ }).count(), 0);
      };
      await open();
      await page.getByText(/没有通过准入/).waitFor({ timeout: 5000 });
      assert.equal(await ultra.count(), 0);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.keyboard.press("Escape");
      await submit.click();
      await page.getByText("ordinary/ordinary · 写入偏好 0").waitFor({ timeout: 5000 });
      for (const change of ["model", "expiry", "unknown"]) {
        await open();
        await ultra.click({ timeout: 5000 });
        if (change === "unknown") {
          // The desktop dropdown keeps its exiting panel mounted briefly.
          // A trigger click during exit dismisses it instead of opening a new panel.
          await page.getByRole("button", { name: "完成", exact: true }).click();
          await page.locator('[data-effort="ultra"]').waitFor({ state: "detached", timeout: 5000 });
        } else {
          await page.keyboard.press("Escape");
        }
        assert.equal(confirmations, 0, "choosing Ultra must not send");
        if (change === "unknown") {
          const prior = checks;
          await page.getByRole("button", { name: "选择对话模型", exact: true }).click();
          assert.equal(await ultra.getAttribute("aria-pressed"), "true");
          await page.keyboard.press("Escape");
          assert.equal(checks, prior, "reopening must not renew the selected turn");
        }
        if (change === "model") await page.getByText("换模型", { exact: true }).click();
        if (change === "expiry") await page.clock.fastForward(21000);
        await submit.click();
        await page.getByText("false/false · 写入偏好 0").waitFor({ timeout: 5000 });
        if (change === "unknown") await page.getByText(/发送结果未知/).waitFor({ timeout: 5000 });
        assert.equal(confirmations, change === "unknown" ? 1 : 0);
      }
      assert.equal(checks, 4);
      await page.goto(preview.url + "?direct");
      await page.getByRole("button", { name: "选择对话模型", exact: true }).click();
      await ultra.click();
      await page.keyboard.press("Escape");
      assert.equal(await page.locator("output").innerText(), "");
      assert.equal(await page.evaluate(() => localStorage.getItem("oc_v5_effort:chat")), "ultra");
      await page.clock.fastForward(60000);
      const text = await page.evaluate(() => crypto.randomUUID());
      await page.getByLabel("新草稿").fill(text);
      await page.getByText("发送草稿", { exact: true }).click();
      await page.getByText("ultra:" + text, { exact: true }).waitFor({ timeout: 5000 });
      await page.getByLabel("新草稿").fill("next");
      await page.getByText("发送草稿", { exact: true }).click();
      await page.getByText("ultra:" + text + "|ultra:next", { exact: true }).waitFor({ timeout: 5000 });
      await page.reload();
      await page.getByRole("button", { name: "选择对话模型", exact: true }).click();
      const selected = page.locator('[data-effort="ultra"]');
      await selected.waitFor({ timeout: 5000 });
      assert.equal(await selected.getAttribute("aria-pressed"), "true");
      assert.equal(await page.getByText(/仅本次|退出 Ultra/).count(), 0);
      await page.locator('[data-effort="max"]').click();
      await page.keyboard.press("Escape");
      await page.getByLabel("新草稿").fill("manual");
      await page.getByText("发送草稿", { exact: true }).click();
      await page.getByText("max:manual", { exact: true }).waitFor({ timeout: 5000 });
      assert.equal(await page.evaluate(() => localStorage.getItem("oc_v5_effort:chat")), "max");
      assert.equal(checks, 4);
      assert.equal(confirmations, 1);
      await page.goto(`${preview.url}?persistent`);
      const trigger = page.getByRole("button", { name: "选择对话模型", exact: true });
      await trigger.click({ timeout: 5000 });
      const persistent = page.locator('[data-effort="persistent"]');
      await persistent.click({ timeout: 5000 });
      assert.equal(await persistent.getAttribute("aria-pressed"), "true");
      assert.equal(await page.locator('[data-effort="max"]').count(), 0);
      assert.equal(await page.getByLabel("最长用时").count(), 0);
      assert.equal(await page.getByLabel("Token 预算").count(), 0);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.keyboard.press("Escape");
      await persistent.waitFor({ state: "detached", timeout: 5000 });
      assert.match(await trigger.innerText(), /持续/);
      const draft = page.getByLabel("消息输入框");
      const send = page.getByRole("button", { name: "发送", exact: true });
      await draft.fill("first");
      await send.click();
      assert.equal(await page.locator("output").innerText(), "first:persistent");
      await draft.fill("followup");
      await send.click();
      assert.equal(await page.locator("output").innerText(), "followup:normal");
      assert.equal(await page.evaluate(() => localStorage.getItem("oc_v5_effort:chat")), "max");
      await page.close();
    }
  } finally {
    await browser?.close();
    await preview?.close();
    rmSync(assetDir, { recursive: true, force: true });
  }
});
