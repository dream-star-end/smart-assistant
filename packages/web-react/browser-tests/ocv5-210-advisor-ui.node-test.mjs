import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { chromium } from "playwright-core";
import { resolveBrowserExecutable } from "../../../scripts/lib/resolve-browser.mjs";
import { buildHarnessPage } from "./harness-page.mjs";
import { startPreviewServer } from "./process-disclosure-app-server.mjs";
import { BOARD_SESSION } from "./process-disclosure-story.mjs";

// The old AgentPicker and IdentityManual harnesses are gone. Build the real App and
// stylesheet once; keep the profile, HTTP state and session sockets separate per case.
let assetDir, browser;
before(async () => {
  assetDir = mkdtempSync(join(tmpdir(), "oc-preferences-"));
  await buildHarnessPage({ harness: "goal-start-harness.tsx", assetDir });
  browser = await chromium.launch({ executablePath: resolveBrowserExecutable(), headless: true, args: ["--no-sandbox"] });
});
after(async () => {
  await browser?.close();
  if (assetDir) rmSync(assetDir, { recursive: true, force: true });
});

async function openPreview(t) {
  const preview = await startPreviewServer(assetDir);
  const errors = [];
  let page;
  t.after(async () => {
    await page?.close();
    for (const ws of preview.wss.clients) ws.terminate();
    await new Promise((done) => preview.wss.close(done));
    await new Promise((done) => preview.server.close(done));
    assert.deepEqual(errors, []);
  });
  page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.on("pageerror", (error) => errors.push(error.message));
  page.setDefaultTimeout(15_000);
  const { origin } = new URL(preview.url);
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  return { page, url: preview.url };
}

// INC-20260915-ADVISOR-CONSULT-CARD: the replacement picker must not silently select the first model.
test("ocv5-210-advisor-ui harness retired with AgentPicker cleanup: ModelSelector keeps an unavailable advisor unselected until explicit keyboard confirmation", { timeout: 90_000 }, async (t) => {
  const { page, url } = await openPreview(t);
  const writes = [];
  const replacement = "antigravity-gemini-4-neon";
  let configured = "MiniMax-M3";
  await page.route((endpoint) => endpoint.pathname === "/api/collaboration-config", async (route) => {
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON();
      writes.push(body);
      configured = body.advisorModel;
    }
    await route.fulfill({ json: {
      rev: 7 + writes.length, defaultMode: "solo", defaultAdvisorModel: null,
      session: { mode: "advisor", advisorModel: configured, configVersion: "v1:advisor:" + configured, source: "session" },
      advisorConsultParents: ["ccb"], advisorConsultAllowed: true, parentEngine: "ccb",
      advisorModels: [
        { id: "gpt-6.3-astra", label: "GPT-6.3-Astra", engine: "codex" },
        { id: replacement, label: "Gemini 4 Neon", engine: "antigravity" },
      ],
    } });
  });

  const open = async () => {
    await page.goto(url);
    await page.getByTestId("model-trigger-collab-badge").filter({ hasText: "顾问" }).waitFor();
    await page.getByRole("button", { name: "选择对话模型" }).click();
  };
  const picker = page.getByRole("combobox", { name: "选择顾问型号" });
  await open();
  await page.getByText(/MiniMax-M3 当前不可用/).waitFor();
  assert.equal(await picker.getAttribute("data-value"), "");
  await picker.press("ArrowDown");
  const options = page.getByRole("option");
  await options.first().waitFor();
  assert.deepEqual(await options.evaluateAll((rows) => rows.map((row) => row.dataset.value)), ["gpt-6.3-astra", replacement]);
  await picker.press("Escape");
  await options.first().waitFor({ state: "hidden" });
  assert.equal(await picker.getAttribute("data-value"), "");
  assert.deepEqual(writes, []);

  await picker.press("ArrowDown");
  await options.first().waitFor();
  await picker.press("End");
  const [saved] = await Promise.all([
    page.waitForResponse((res) => res.url().includes("/api/collaboration-config") && res.request().method() === "PUT"),
    picker.press("Enter"),
  ]);
  assert.equal(saved.status(), 200);
  assert.deepEqual(writes, [{ sessionId: BOARD_SESSION, mode: "advisor", advisorModel: replacement, expectedRev: 7 }]);
  await open();
  assert.equal(await picker.getAttribute("data-value"), replacement);
  assert.equal(await page.getByText(/MiniMax-M3 当前不可用/).count(), 0);
});

test("About Me: shortcut save preserves edits on conflict; accepting the latest profile refreshes the next write version", { timeout: 90_000 }, async (t) => {
  const { page, url } = await openPreview(t);
  const writes = [];
  let profile = { text: "原始备注", version: "v1", limit: 4000 };
  await page.route("**/api/agents/main/memory/memory", (route) =>
    route.fulfill({ json: { kind: "index", text: "", files: [], version: "idx1" } }),
  );
  await page.route("**/api/agents/main/memory/user", async (route) => {
    const req = route.request();
    if (req.method() === "GET") return route.fulfill({ json: { target: "user", ...profile } });
    if (req.method() !== "PUT") return route.abort();
    const data = req.postDataJSON();
    writes.push(data);
    if (writes.length === 1) profile = { ...profile, version: "v2", text: "另一端新备注" };
    if (data.version !== profile.version) return route.fulfill({ status: 409, json: { conflict: profile } });
    profile = { ...profile, version: "v3", text: data.text };
    await route.fulfill({ json: { ok: true, version: profile.version } });
  });

  const openProfile = async () => {
    await page.goto(new URL("/memory", url).href);
    await page.getByTestId("memory-workspace").getByRole("tab", { name: "关于我" }).click();
  };
  const tab = page.getByTestId("memory-about-me-tab");
  const notes = tab.getByLabel("关于我自由补充");
  const save = tab.getByRole("button", { name: "保存更改" });
  await openProfile();
  assert.equal(await notes.inputValue(), "原始备注");
  await notes.fill("本地编辑");
  await save.waitFor();
  await page.keyboard.press("Control+s");
  const useLatest = tab.getByRole("button", { name: "放弃我的修改，载入最新" });
  await useLatest.waitFor();
  assert.equal(await notes.inputValue(), "本地编辑");
  assert.deepEqual(writes, [{ text: "本地编辑", version: "v1" }]);
  await useLatest.click();
  await save.waitFor({ state: "hidden" });
  assert.equal(await notes.inputValue(), "另一端新备注");

  await notes.fill("合并后的备注");
  await save.click();
  await save.waitFor({ state: "hidden" });
  assert.deepEqual(writes, [{ text: "本地编辑", version: "v1" }, { text: "合并后的备注", version: "v2" }]);
  await openProfile();
  assert.equal(await notes.inputValue(), "合并后的备注");
});
