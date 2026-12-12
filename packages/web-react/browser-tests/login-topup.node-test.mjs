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

test("login: expired session → personal plans and pack → organization wallet and retry", { timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "oc-login-topup-"));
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
    const org = {
      id: "org-1", name: "设计组", role: "owner", status: "active", billing_enabled: true,
    };
    const user = {
      id: "u1", email: "owner@example.test", display_name: "小林", email_verified: true,
      role: "user", credits: "1000", org,
    };
    const token = { access_token: "login-fixture", access_exp: Math.floor(Date.now() / 1000) + 3600, remember: true };
    const plans = [
      { code: "lite", name: "轻量版", price_cents: "2900", monthly_credits: "1000", period_days: 30, tier: 1 },
      { code: "pro", name: "专业版", price_cents: "9900", monthly_credits: "5000", period_days: 30, tier: 2 },
    ];
    let login;
    let balanceReads = 0;
    let topups = 0;
    const orders = [];
    await page.route("**/api/**", (route) => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      const json = (body, status = 200) => route.fulfill({ status, json: body });
      switch (path) {
        case "/api/auth/refresh":
          return login ? json(token) : json({ error: { code: "INVALID_REFRESH", message: "refresh token expired" } }, 401);
        case "/api/auth/login":
          login = [req.method(), req.postDataJSON().email];
          return json({ ...token, user });
        case "/api/me":
          return json({ user });
        case "/api/me/usage":
          return json({ ledger: { rows: [], next_before: null } });
        case "/api/me/usage/report":
          return json({ ledger: { trend: [], by_reason: [] } });
        case "/api/subscription/plans":
          return json({ ok: true, data: { plans } });
        case "/api/subscription/me":
          return json({ ok: true, data: {
            subscription: {
              plan_code: "lite", plan_name: "轻量版", tier: 1, status: "active", paid: true,
              period_start: "2026-12-01", period_end: "2026-12-31", period_credits: "900",
              monthly_credits: "1000", price_cents: "2900",
            },
            balance: { wallet: "100", period: "900", total: "1000" },
          } });
        case "/api/org":
          return json({ org: { ...org, member_count: 3, max_members: 10, credits: "3000", team_count: 0 } });
        case "/api/org/subscription":
          return json({ subscription: null, plans: [] });
        case "/api/org/teams":
          return json({ teams: [] });
        case "/api/org/balance":
          return json({ credits: ++balanceReads === 1 ? "3000" : "5000" });
        case "/api/subscription/upgrade":
        case "/api/subscription/pack":
        case "/api/org/topup":
          orders.push([req.method(), path, req.postDataJSON(), req.headers().authorization]);
          if (path === "/api/org/topup" && ++topups === 2) {
            return json({ ok: true, data: {
              order_no: "org-fixture", qrcode_url: "weixin://fixture", mobile_url: null, amount_cents: "50000",
            } });
          }
          return json({ error: { message: "payment provider unavailable" } }, 503);
        default:
          return route.continue();
      }
    });

    await page.goto(preview.url);
    await page.getByText("登录已过期，请重新登录").waitFor();
    await page.getByLabel("邮箱", { exact: true }).fill(user.email);
    await page.getByLabel("密码", { exact: true }).fill("fixture password");
    await page.getByRole("button", { name: "登录", exact: true }).click();
    const account = page.getByRole("button", { name: "账号菜单" });
    await account.click();
    assert.deepEqual(login, ["POST", user.email]);
    await page.getByTestId("account-menu-billing-card").click();
    await page.getByRole("button", { name: "套餐与加量包" }).click();
    const personal = page.getByRole("dialog", { name: "套餐订阅" });
    await personal.getByText("专业版", { exact: true }).waitFor();
    await personal.getByRole("button", { name: "升档" }).click();
    const personalError = personal.getByText("创建订单失败", { exact: true });
    await personalError.waitFor();
    assert.doesNotMatch(await personal.innerText(), /payment provider unavailable/);
    await personal.getByRole("button", { name: "加量", exact: true }).click();
    await personal.getByRole("button", { name: "加量", disabled: false, exact: true }).waitFor();
    await personalError.waitFor();
    await personal.getByRole("button", { name: "关闭", exact: true }).click();
    await page.getByRole("dialog", { name: "设置", exact: true }).getByRole("button", { name: "关闭", exact: true }).click();

    await account.click();
    await page.getByTestId("account-menu-org-item").click();
    await page.waitForURL("**/org");
    await page.getByTestId("org-workspace-view").locator("header").getByRole("button", { name: "组织充值" }).click();
    const wallet = page.getByRole("dialog", { name: "组织充值" });
    const amount = wallet.getByLabel("充值金额（元）");
    const submit = wallet.getByRole("button", { name: "发起充值" });
    assert.ok(await submit.isDisabled());
    await wallet.getByRole("button", { name: "¥100", exact: true }).click();
    assert.equal(await amount.inputValue(), "100");
    await wallet.getByRole("button", { name: "¥500", exact: true }).click();
    assert.equal(await amount.inputValue(), "500");
    await wallet.getByText("¥500.00", { exact: true }).waitFor();
    await submit.click();
    await wallet.getByText("发起充值失败，请稍后重试。", { exact: true }).waitFor();
    assert.doesNotMatch(await wallet.innerText(), /payment provider unavailable/);
    assert.equal(await amount.inputValue(), "500");
    assert.equal(balanceReads, 0, "failed order must not start polling");
    await submit.click();
    await page.getByRole("dialog", { name: "充值成功" }).getByText("已到账 ¥500.00").waitFor();
    assert.match(await page.getByTestId("org-topup-credited").innerText(), /入账 2,000 积分/);
    const auth = "Bearer login-fixture";
    const topup = ["POST", "/api/org/topup", { amount_cents: "50000" }, auth];
    assert.deepEqual(orders, [
      ["POST", "/api/subscription/upgrade", { plan_code: "pro" }, auth],
      ["POST", "/api/subscription/pack", {}, auth],
      topup, topup,
    ]);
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
