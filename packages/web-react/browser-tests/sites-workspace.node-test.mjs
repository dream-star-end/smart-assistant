import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveBrowserExecutable } from "../../../scripts/lib/resolve-browser.mjs";
import { buildHarnessPage } from "./harness-page.mjs";
import { startPreviewServer } from "./process-disclosure-app-server.mjs";

const { chromium } = createRequire(import.meta.url)("playwright-core");

test("sites: list → detail → rename rollback and retry → new website chat draft", { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-sites-workspace-"));
  let preview;
  let browser;
  try {
    await buildHarnessPage({ harness: "goal-start-harness.tsx", assetDir: dir });
    preview = await startPreviewServer(dir);
    browser = await chromium.launch({
      executablePath: resolveBrowserExecutable(),
      headless: true,
      args: ["--no-sandbox"],
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const timestamp = new Date().toISOString();
    const site = {
      id: "site-1", slug: "notes-lab", title: "笔记实验室", url: "https://notes-lab.example.test",
      visibility: "public", customDomain: null, customDomainStatus: "none", hasServerApi: false,
      fileCount: 3, sizeBytes: 2048, spaMode: true, edgeRevision: 1, contentSha256: "a".repeat(64),
      createdAt: timestamp, updatedAt: timestamp, lastPublishedAt: timestamp,
    };
    const patches = [];
    let reads = 0;
    await page.route("**/api/sites", (route) => route.fulfill({
      json: { enabled: true, baseDomain: "example.test", maxPerUser: 20, maxSiteBytes: 1048576, sites: [site] },
    }));
    await page.route("**/api/sites/notes-lab", (route) => {
      const req = route.request();
      if (req.method() === "GET") {
        reads++;
        return route.fulfill({ json: { site, envVars: [] } });
      }
      if (req.method() !== "PATCH") return route.fulfill({ status: 405 });
      const patch = req.postDataJSON();
      patches.push(patch);
      if (patches.length === 1) {
        return route.fulfill({ status: 422, json: { error: { message: "网站名称不符合要求" } } });
      }
      site.title = patch.title;
      return route.fulfill({ json: { site } });
    });
    await page.route("**/api/sites/notes-lab/analytics?*", (route) => route.fulfill({
      json: { analytics: { days: 7, series: [], totals: { requests: 3, uniqueVisitors: 2, pageViews: 3 } } },
    }));

    await page.goto(new URL("/sites", preview.url).href);
    await page.getByTestId("site-grid-card").getByText("笔记实验室").waitFor();
    await page.getByRole("button", { name: "列表视图" }).click();
    const row = page.getByTestId("site-list-row");
    await row.getByText("notes-lab.example.test").waitFor();
    await row.getByText("笔记实验室").click();
    await page.waitForURL("**/sites/notes-lab");
    const detail = page.getByTestId("site-detail-workspace");
    await detail.getByRole("tab", { name: "设置" }).click();
    const title = detail.getByLabel("网站名称", { exact: true });
    await title.fill("无效标题");
    await title.press("Enter");
    await page.getByText("网站名称不符合要求", { exact: true }).first().waitFor();
    assert.equal(await title.inputValue(), "笔记实验室");
    assert.ok(reads > 0, "detail must load from the selected site's API");

    await title.fill("  旅行笔记  ");
    await title.press("Enter");
    await detail.getByTestId("site-title-save-status").filter({ hasText: "已保存" }).waitFor();
    assert.deepEqual(patches, [{ title: "无效标题" }, { title: "旅行笔记" }]);
    await detail.getByRole("button", { name: "网站", exact: true }).click();
    await row.getByText("旅行笔记").waitFor();

    // Creation hands off a draft, not a direct publish request.
    const prompt = "创建一座带行程筛选的旅行网站";
    await page.getByLabel("描述你想做的网站").fill(prompt);
    await page.getByRole("button", { name: "创建网站", exact: true }).click();
    await page.getByLabel("消息输入框", { exact: true }).waitFor();
    await page.waitForFunction((text) => document.querySelector('textarea[aria-label="消息输入框"]')?.value === text, prompt);
    assert.equal(preview.stats.inboundMessages.length, 0, "draft must not auto-send");
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    if (preview) {
      for (const ws of preview.wss.clients) ws.terminate();
      await new Promise((done) => preview.wss.close(done));
      await new Promise((done) => preview.server.close(done));
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
