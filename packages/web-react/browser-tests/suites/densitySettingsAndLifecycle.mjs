import { join } from "node:path";
import {
  assertCodexDensityTheme,
  assertMobileNavSectionsCollapsed,
  waitForAnimationsSettled,
} from "../densityHelpers.mjs";

export async function runDensitySettingsAndLifecycleSuite(ctx) {
  const {
    CASE_TITLES,
    check,
    browser,
    page,
    DEFAULT_VIEWPORT,
    liveUnitsHtml,
    watchRuntimeErrors,
    serveBuiltAsset,
    getUnreadMarkReadRequests,
    replayRoot,
    getScreenshotPage,
    setScreenshotPage,
  } = ctx;

  await check(CASE_TITLES.T41, async () => {
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await assertCodexDensityTheme(page, "light", { mobile: false });
      const asideWidth = await page.locator("#codex-density-root aside").evaluate((el) => el.getBoundingClientRect().width);
      if (Math.abs(asideWidth - 268) > 1) {
        throw new Error(`1440 下侧栏宽度应为 268px,实际 ${asideWidth}`);
      }
      await assertCodexDensityTheme(page, "dark", { mobile: false });

      await page.setViewportSize({ width: 390, height: 844 });
      // OCV5-998 / OCV5-1040：视口 <768px 时「我的工作台」分组默认折叠以省出移动会话空间，随后展开核验专家/技能/插件入口。
      await assertMobileNavSectionsCollapsed(page);
      await assertCodexDensityTheme(page, "light", { mobile: true });
      await assertCodexDensityTheme(page, "dark", { mobile: true });
      const composerOverflow = await page.locator("#root").evaluate((el) => el.scrollWidth > el.clientWidth + 1);
      if (composerOverflow) throw new Error("Composer 在 390px 发生横向溢出");
    } finally {
      if (await page.getByRole("menu").isVisible().catch(() => false)) {
        await page.keyboard.press("Escape").catch(() => {});
        await page.getByRole("menu").waitFor({ state: "hidden", timeout: 2000 }).catch(() => {});
      }
      await page.evaluate(() => {
        localStorage.removeItem("oc_v5_sidebar_nav_sections_mobile_v1");
        localStorage.removeItem("oc_v5_sidebar_nav_sections_v1");
        localStorage.removeItem("oc_v5_sidebar_more_tools_collapsed_v2");
        localStorage.removeItem("oc_v5_sidebar_more_tools_collapsed_mobile_v2");
        document.documentElement.classList.remove("dark");
      });
      if (DEFAULT_VIEWPORT) await page.setViewportSize(DEFAULT_VIEWPORT);
    }
  });

  await check(CASE_TITLES.T42, async () => {
    const emptyUsage = {
      summary: {
        input_tokens: "0",
        output_tokens: "0",
        cache_read_tokens: "0",
        cache_write_tokens: "0",
        requests_total: "0",
        billed_credits: "0",
        debited_credits: "0",
      },
      legacy_unattributed: {
        requests: "0",
        input_tokens: "0",
        output_tokens: "0",
        cache_read_tokens: "0",
        cache_write_tokens: "0",
        billed_credits: "0",
      },
      savings: {
        savings_credits: null,
        savings_is_estimate: false,
        savings_unavailable: true,
        savings_rows_skipped: 0,
      },
      cache: { hit_rate: null },
      sessions: { rows: [], limit: 20, offset: 0, has_more: false },
      ledger: { rows: [
        { id: "3", delta: "4000", balance_after: "4000", reason: "subscription",
          ref_type: "subscription", ref_id: "order-lite", memo: "grant lite 4000", created_at: "2026-10-29T01:41:49Z" },
        { id: "2", delta: "-300", balance_after: "0", reason: "subscription_expire",
          ref_type: "subscription", ref_id: "order-lite", memo: "expire 300 on lite renew/rollover", created_at: "2026-10-29T01:41:49Z" },
        { id: "1", delta: "300", balance_after: "300", reason: "subscription",
          ref_type: "subscription", ref_id: null, memo: "free subscription bootstrap", created_at: "2026-10-29T01:36:44Z" },
      ], next_before: null },
      cutoff_started_at: null,
    };
    const emptyReport = {
      window: "30d",
      summary: {
        requests: "0",
        input_tokens: "0",
        output_tokens: "0",
        cache_read_tokens: "0",
        cache_write_tokens: "0",
        credits: "0",
      },
      trend: [],
      models: [],
      ledger: { trend: [], by_reason: [] },
    };
    await page.route("**/api/public/models", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ models: [] }),
      }),
    );
    await page.route("**/api/subscription/me", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          data: {
            subscription: {
              plan_code: "free",
              plan_name: "Free",
              status: "active",
              period_start: "2026-08-01T00:00:00.000Z",
              period_end: "2026-09-01T00:00:00.000Z",
              period_credits: "0",
              monthly_credits: "0",
              price_cents: "0",
              tier: 0,
              paid: false,
            },
            balance: { wallet: "0", period: "0", total: "0" },
          },
        }),
      }),
    );
    // OCV5-96(selfhost 435c29adc):用量页 best-effort 拉 listSessions 补会话标题;
    // 失败静默,但 harness 对未登记请求 404 会计入运行时错误,这里登记空列表。
    await page.route("**/api/sessions/list**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ sessions: [] }),
      }),
    );
    await page.route("**/api/desktop/**", (route, request) => {
      const pathname = new URL(request.url()).pathname;
      if (pathname === "/api/desktop/releases/latest") {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            version: "0.5.0",
            configured: false,
            releasePageUrl: "https://github.com/dream-star-end/smart-assistant/releases/latest",
            publishedAt: null,
            notes: "",
            platforms: {
              "win32-x64": { url: null, fileName: "Clarvy-Setup-0.5.0-x64.exe", sha256: null, size: null, signed: false },
              "darwin-arm64": { url: null, fileName: "Clarvy-0.5.0-arm64.dmg", sha256: null, size: null, signed: false },
              "darwin-x64": { url: null, fileName: "Clarvy-0.5.0-x64.dmg", sha256: null, size: null, signed: false },
            },
          }),
        });
      }
      if (pathname === "/api/desktop/devices") {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            local_mode_available: false,
            kill_switch: false,
            active_routing_mode: "cloud",
            devices: [],
          }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: "{}",
      });
    });
    await page.route("**/api/me/**", (route, request) => {
      const pathname = new URL(request.url()).pathname;
      if (pathname.startsWith("/api/me/preferences")) {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ prefs: {} }),
        });
      }
      if (pathname.startsWith("/api/me/usage/report")) {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(emptyReport),
        });
      }
      if (pathname.startsWith("/api/me/usage")) {
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify(emptyUsage),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: "{}",
      });
    });

    const probe = page.locator("#settings-shell-root");
    if (await page.getByRole("dialog", { name: "设置" }).count() !== 0) {
      throw new Error("设置壳探针默认就把 Dialog 打开了，会盖住其余 harness");
    }

    // 390 移动端采用原生全屏分组首页 + 二级钻入（无 tablist，不展示快捷键），覆盖拆分后的清爽分区（账户/通用/个性化/关于）。
    const MOBILE_SECTIONS = [
      ["account", "账户", "积分余额"],
      ["preferences", "通用", "外观"],
      ["memory", "个性化", "还没有长期记忆"],
      ["about", "关于", "Clarvy · 让复杂，从简。"],
    ];

    async function assertNoOverflow(dialog, label) {
      const overflow = await dialog.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
      if (overflow) throw new Error(`设置壳在 ${label} 发生横向溢出`);
    }

    async function assertTheme(theme, viewport) {
      await page.evaluate(async (next) => {
        const root = document.documentElement;
        const open = document.querySelector('[role="dialog"][data-state="open"]');
        if (!open) throw new Error("切换主题前设置弹窗已关闭");
        root.classList.toggle("dark", next === "dark");
        // The shared harness restyles every mounted probe. Measure the
        // settings dialog only after the new theme has actually painted.
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        if (root.classList.contains("dark") !== (next === "dark") ||
            !open.isConnected || open.getAttribute("data-state") !== "open") {
          throw new Error(`设置切换至 ${next} 时主题未生效或弹窗意外关闭`);
        }
      }, theme);

      const dialog = page.getByRole("dialog", { name: "设置" });
      await dialog.waitFor({ state: "visible", timeout: 6000 });
      await assertNoOverflow(dialog, `${viewport} ${theme}`);

      if (viewport === "390") {
        if ((await dialog.getByRole("tablist").count()) !== 0) {
          throw new Error(`390 移动端不应渲染 tablist(${theme})`);
        }
        await dialog.getByTestId("settings-mobile-home").waitFor({ state: "visible", timeout: 3000 });
        if ((await dialog.getByRole("button", { name: /快捷键/ }).count()) !== 0) {
          throw new Error(`390 移动端首页不应展示快捷键入口(${theme})`);
        }
      } else {
        const tablist = dialog.getByRole("tablist", { name: "设置分区" });
        const orientation = await tablist.getAttribute("aria-orientation");
        if (orientation !== "vertical") {
          throw new Error(`1440 没有竖导航(${theme}): ${orientation}`);
        }
        const width = await tablist.evaluate(
          (el) => (el.closest(".border-r") ?? el).getBoundingClientRect().width,
        );
        if (Math.abs(width - 228) > 1) {
          throw new Error(`1440 竖导航应为 228px,实际 ${width}(${theme})`);
        }
        if ((await dialog.getByTestId("settings-account-card").count()) !== 1 ||
            (await dialog.getByRole("searchbox", { name: "搜索" }).count()) !== 1 ||
            (await dialog.getByRole("tab", { name: "个性化", exact: true }).count()) !== 1 ||
            (await dialog.getByRole("tab", { name: "消息渠道", exact: true }).count()) !== 1 ||
            (await dialog.getByRole("tab", { name: "快捷键", exact: true }).count()) !== 1) {
          throw new Error(`1440 设置左导缺少账号卡、搜索框或拆分后的 8 项平铺分区(${theme})`);
        }
        if ((await tablist.getByText("账户与使用").count()) !== 0 ||
            (await tablist.getByText("偏好与连接").count()) !== 0 ||
            (await tablist.getByText("关于与高级").count()) !== 0) {
          throw new Error(`1440 设置左导不应渲染旧分组头(${theme})`);
        }
      }
    }

    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await probe.getByRole("button", { name: "打开设置壳" }).click();
      const dialog = page.getByRole("dialog", { name: "设置" });
      await dialog.waitFor({ state: "visible", timeout: 6000 });
      // SettingsShellProbe 传入 initialSection="about"，390 移动端直达二级详情页，点击「返回设置」回到原生分组首页。
      await dialog.getByTestId("settings-mobile-detail-title").waitFor({ state: "visible", timeout: 3000 });
      await dialog.getByRole("button", { name: "返回设置" }).click();
      await assertTheme("light", "390");
      for (const [id, title, marker] of MOBILE_SECTIONS) {
        await dialog.locator(`[data-mobile-section="${id}"]`).click();
        const detailTitle = dialog.getByTestId("settings-mobile-detail-title");
        await detailTitle.waitFor({ state: "visible", timeout: 3000 });
        if (((await detailTitle.textContent()) ?? "").trim() !== title) {
          throw new Error(`390 钻入「${id}」后标题不匹配: ${await detailTitle.textContent()}`);
        }
        await dialog.getByText(marker, { exact: true }).waitFor({ state: "visible", timeout: 5000 });
        if (id === "account") {
          await dialog.getByTestId("account-quota-card").waitFor({ state: "visible", timeout: 3000 });
          await dialog.getByText("订单生效，旧额度结清", { exact: false }).waitFor({ state: "visible" });
          const ledger = await dialog.getByRole("list").filter({ hasText: "旧额度结清" }).innerText();
          if (!ledger.includes("订阅额度到账") || !ledger.includes("新周期额度另行到账") || /订阅扣费|expire 300/.test(ledger)) {
            throw new Error(`订单替换免费额度仍误报到期/扣费: ${ledger}`);
          }
        }
        if (id === "preferences") {
          await dialog.getByTestId("theme-selector-grid").waitFor({ state: "visible", timeout: 3000 });
        }
        if (id === "memory") {
          await dialog.getByTestId("memory-workspace").waitFor({ state: "visible", timeout: 3000 });
        }
        await assertNoOverflow(dialog, `390 分区 ${title}`);
        await dialog.getByRole("button", { name: "返回设置" }).click();
        await dialog.getByTestId("settings-mobile-home").waitFor({ state: "visible", timeout: 3000 });
      }
      await assertTheme("dark", "390");

      await page.setViewportSize({ width: 1440, height: 900 });
      await assertTheme("light", "1440");
      await assertTheme("dark", "1440");
      // Verify the return transition while the settings dialog is still
      // mounted. Do not overlap a whole-page theme change with portal teardown
      // and the next probe's viewport reset.
      await assertTheme("light", "1440");

      await dialog.getByRole("button", { name: "关闭" }).click();
      await dialog.waitFor({ state: "hidden", timeout: 3000 });
    } finally {
      const openDialog = page.getByRole("dialog", { name: "设置" });
      if (await openDialog.isVisible().catch(() => false)) {
        await openDialog.getByRole("button", { name: "关闭" }).click().catch(() => {});
        await openDialog.waitFor({ state: "hidden", timeout: 2000 }).catch(() => {});
      }
      if (DEFAULT_VIEWPORT) await page.setViewportSize(DEFAULT_VIEWPORT);
      await page.evaluate(
        () =>
          new Promise((resolve) => {
            document.documentElement.classList.remove("dark");
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined)));
          }),
      );
    }
  });

  await check(CASE_TITLES.T44, async () => {
    await page.getByTestId("unread-request-probe").waitFor({ state: "visible", timeout: 3000 });
    await page.waitForTimeout(50);
    for (let i = 0; i < 30; i += 1) {
      await page.evaluate(() => window.__rerenderUnreadProbe());
      await page.waitForTimeout(0);
    }
    await page.waitForTimeout(50);
    if (getUnreadMarkReadRequests() !== 0) {
      throw new Error(`running 期间流式刷新不应 mark-read，实际 ${getUnreadMarkReadRequests()}`);
    }
    await page.evaluate(() => window.__completeUnreadProbe());
    for (let i = 0; i < 40 && getUnreadMarkReadRequests() === 0; i += 1) {
      await page.waitForTimeout(50);
    }
    if (getUnreadMarkReadRequests() !== 1) {
      throw new Error(`当前会话终态后应只发一次 mark-read，实际 ${getUnreadMarkReadRequests()}`);
    }
    for (let i = 0; i < 30; i += 1) {
      await page.evaluate(() => window.__rerenderUnreadProbe());
      await page.waitForTimeout(0);
    }
    await page.waitForTimeout(100);
    if (getUnreadMarkReadRequests() !== 1) {
      throw new Error(`30 次流式刷新形成 mark-read 请求风暴:${getUnreadMarkReadRequests()}`);
    }
  });

  // 主 harness 仍在:预览用例没有把它换成空页面(否则后续缺席断言全部恒真)。
  await check(CASE_TITLES.T47, async () => {
    const probe = page.getByTestId("coding-assistant-route-probe");
    await probe.waitFor({ state: "visible", timeout: 3000 });
    const text = await probe.textContent();
    if (text !== "CODING_ASSISTANT_ROUTE:glm-5.3-zai") {
      throw new Error(`编程助手官方教程路由错误:${text}`);
    }
  });

  await check(CASE_TITLES.T45, async () => {
    const root = page.locator("#stopped-turn-root");
    await root.getByRole("status", { name: "已停止生成" }).first().waitFor({ state: "visible", timeout: 3000 });
    await root.getByText("已经写出的部分回答，包含结论草稿。", { exact: true }).waitFor({
      state: "visible",
      timeout: 3000,
    });
    // OCV5-359:有动作条的回答,requestId/积分默认不常显 —— 桌面 hover 时在行尾淡显,
    // 且常驻「更多操作」菜单底部明细。两条路径都要真能拿到。
    const stoppedRow = root.getByTestId("assistant-row").filter({ hasText: "已经写出的部分回答" });
    const stoppedReq = stoppedRow.getByRole("button", { name: "复制请求ID req-stopped-turn-display" });
    await stoppedRow.hover();
    await stoppedReq.waitFor({ state: "visible", timeout: 3000 });
    await page.waitForFunction(
      (el) => el instanceof HTMLElement && getComputedStyle(el.closest("[data-testid=assistant-meta]").parentElement).opacity === "1",
      await stoppedReq.elementHandle(),
      { timeout: 3000 },
    );
    await root.getByLabel("消耗 4096 积分").first().waitFor({ state: "visible", timeout: 3000 });
    await stoppedRow.getByRole("button", { name: "更多操作" }).click();
    const stoppedMenu = page.getByRole("menu");
    await stoppedMenu.getByRole("menuitem", { name: "复制请求ID req-stopped-turn-display" }).waitFor({
      state: "visible",
      timeout: 3000,
    });
    await stoppedMenu.getByLabel("消耗 4096 积分").waitFor({ state: "visible", timeout: 3000 });
    await waitForAnimationsSettled(stoppedMenu);
    await page.keyboard.press("Escape");
    await stoppedMenu.waitFor({ state: "hidden", timeout: 3000 });
    await root.getByRole("button", { name: /思考|已思考/ }).first().waitFor({ state: "visible", timeout: 3000 });
    // OCV5-846: records_unpublished 空窗静默补齐，不再叠显「过程记录整理中…」状态条，仍保留 requestId 与积分。
    if ((await root.getByRole("status", { name: "过程记录整理中" }).count()) !== 0) {
      throw new Error("records_unpublished 空窗不应叠显「过程记录整理中」状态条");
    }
    await root.getByRole("button", { name: "复制请求ID req-unpublished-window" }).waitFor({
      state: "visible",
      timeout: 3000,
    });
    await root.getByLabel("消耗 256 积分").waitFor({ state: "visible", timeout: 3000 });
    if ((await root.getByText("过程记录正在整理，稍后会自动补齐思考与工具卡片。").count()) !== 0) {
      throw new Error("过程占位不应作为 assistant 正文气泡");
    }
    if (await root.getByRole("alert").count() !== 0) {
      throw new Error("中断 turn 不应渲染红卡");
    }
    if ((await root.getByRole("button", { name: /重试|重新尝试/ }).count()) !== 0) {
      throw new Error("中断 turn 不应显示重试");
    }
  });

  await check(CASE_TITLES.T59, async () => {
    const result = await page.evaluate(() => window.__replayDrive.runPhaseAInterleavedAssistantReset());
    const expected = [
      "m-browser-phase-a-interleave",
      "browser-phase-a-thinking",
      "browser-phase-a-a1",
      "browser-phase-a-tool",
      "browser-phase-a-a2",
    ];
    if (JSON.stringify(result.ids) !== JSON.stringify(expected)) {
      throw new Error(`Phase-A interleaved reset 顺序坍塌:${JSON.stringify(result)}`);
    }
    if (result.sending) throw new Error("Phase-A 完成后仍在发送");
    if (!result.unpublished || result.fallbackText) {
      throw new Error(`Phase-A interleaved reset fallback 未隐藏或仍有正文:${JSON.stringify(result)}`);
    }
    if (result.a1Text !== "BROWSER_PHASE_A_INTERLEAVE_A1" || result.a2Text !== "BROWSER_PHASE_A_INTERLEAVE_A2") {
      throw new Error(`Phase-A interleaved reset 丢正文段:${JSON.stringify(result)}`);
    }
    await replayRoot.getByText("BROWSER_PHASE_A_INTERLEAVE_A1", { exact: true }).waitFor({
      state: "visible",
      timeout: 3000,
    });
    await replayRoot.getByText("BROWSER_PHASE_A_INTERLEAVE_A2", { exact: true }).waitFor({
      state: "visible",
      timeout: 3000,
    });
    if ((await replayRoot.getByText("BROWSER_PHASE_A_INTERLEAVE_A1BROWSER_PHASE_A_INTERLEAVE_A2", { exact: true }).count()) !== 0) {
      throw new Error("Phase-A interleaved reset 渲染了 fallback 整块正文");
    }
  });

  await check(CASE_TITLES.T62, async () => {
    const result = await page.evaluate(() => window.__replayDrive.runPhaseALastSegmentIdCollision());
    if (result.sending) throw new Error("Phase-A 完成后仍在发送");
    const texts = result.visibleAssistant.map((row) => row.text);
    if (JSON.stringify(texts) !== JSON.stringify(["BROWSER_PHASE_A_COLLIDE_A1", "BROWSER_PHASE_A_COLLIDE_FINAL"])) {
      throw new Error(`Phase-A 同 id fallback 吞掉最后一段正文:${JSON.stringify(result)}`);
    }
    if (result.unpublishedRowHidden || result.unpublishedRowText !== "BROWSER_PHASE_A_COLLIDE_FINAL") {
      throw new Error(`unpublished 行应承载最后一段正文而非隐藏:${JSON.stringify(result)}`);
    }
    await replayRoot.getByText("BROWSER_PHASE_A_COLLIDE_A1", { exact: true }).waitFor({
      state: "visible",
      timeout: 3000,
    });
    await replayRoot.getByText("BROWSER_PHASE_A_COLLIDE_FINAL", { exact: true }).waitFor({
      state: "visible",
      timeout: 3000,
    });
    if ((await replayRoot.getByText("BROWSER_PHASE_A_COLLIDE_A1BROWSER_PHASE_A_COLLIDE_FINAL", { exact: true }).count()) !== 0) {
      throw new Error("渲染了 fallback 拼接整块正文");
    }
  });

  await check(CASE_TITLES.T64, async () => {
    const deferred = await page.evaluate(() =>
      window.__replayDrive.runPhaseBDeferredLastSegmentIdCollision("deferred"));
    if (deferred.sending) throw new Error("Phase-B 终态后仍在发送");
    const texts = deferred.visibleAssistant.map((row) => row.text);
    if (JSON.stringify(texts) !== JSON.stringify(["BROWSER_PB_DEFER_A1", "BROWSER_PB_DEFER_FINAL"])) {
      throw new Error(`Phase-B deferred 空壳吞掉最后一段正文:${JSON.stringify(deferred)}`);
    }
    if (deferred.lastSegmentDeferred) {
      throw new Error(`最后一段仍以 deferred locator 形态渲染(占位卡无正文):${JSON.stringify(deferred)}`);
    }
    await replayRoot.getByText("BROWSER_PB_DEFER_FINAL", { exact: true }).waitFor({
      state: "visible",
      timeout: 3000,
    });
    if ((await replayRoot.getByText("正在读取真实 Agent 记录…", { exact: true }).count()) !== 0) {
      throw new Error("最后一段槽位渲染了 deferred 占位卡而不是已流式正文");
    }
    if ((await replayRoot.getByText("BROWSER_PB_DEFER_A1BROWSER_PB_DEFER_FINAL", { exact: true }).count()) !== 0) {
      throw new Error("渲染了 fallback 拼接整块正文");
    }
    const exact = await page.evaluate(() =>
      window.__replayDrive.runPhaseBDeferredLastSegmentIdCollision("exact"));
    if (exact.lastSegmentText !== "BROWSER_PB_DEFER_FINAL_EXACT" || !exact.helperFieldGone) {
      throw new Error(`真实 record 到达后未整体替换/辅助字段未消失:${JSON.stringify(exact)}`);
    }
    await replayRoot.getByText("BROWSER_PB_DEFER_FINAL_EXACT", { exact: true }).waitFor({
      state: "visible",
      timeout: 3000,
    });
  });

  await check(CASE_TITLES.T49, async () => {
    const result = await page.evaluate(() => window.__replayDrive.runPhaseAEmptyUnitsReset());
    if (JSON.stringify(result.roles) !== JSON.stringify(["user", "thinking", "tool", "plan", "assistant"])) {
      throw new Error(`Phase-A empty units reset 丢过程行:${JSON.stringify(result)}`);
    }
    if (result.sending) throw new Error("Phase-A 完成后仍在发送");
    if (!result.unpublished || result.thinkingId !== "browser-phase-a-thinking"
      || result.toolId !== "browser-phase-a-tool" || result.planId !== "browser-phase-a-plan") {
      throw new Error(`Phase-A empty units reset 缺行:${JSON.stringify(result)}`);
    }
    const thinkingHeader = replayRoot.getByRole("button", { name: /思考|已思考/ }).first();
    await thinkingHeader.waitFor({ state: "visible", timeout: 3000 });
    await thinkingHeader.click();
    await replayRoot.getByText("BROWSER_PHASE_A_RESET_THINKING", { exact: false }).waitFor({
      state: "visible",
      timeout: 3000,
    });
    await replayRoot.getByText("BROWSER_PHASE_A_RESET_ANSWER", { exact: true }).waitFor({
      state: "visible",
      timeout: 3000,
    });
  });

  await check(CASE_TITLES.T55, async () => {
    const result = await page.evaluate(() => window.__replayDrive.runPhaseBDeferredAgentGroupReset());
    if (!result.liveAgentGroupId || result.liveAgentGroupId !== "browser-phase-b-live-ag") {
      throw new Error(`Phase-B empty units reset 丢 live agent-group:${JSON.stringify(result)}`);
    }
    if (!result.deferredAgentGroupId || result.payloadBytes !== 1572864) {
      throw new Error(`Phase-B empty units reset 缺 deferred stub:${JSON.stringify(result)}`);
    }
    if (result.liveThinkingKept) {
      throw new Error(`Phase-B exact thinking 未替换 live thinking:${JSON.stringify(result)}`);
    }
    if (result.tapeThinkingId !== "browser-phase-b-tape-thinking") {
      throw new Error(`Phase-B empty units reset 缺 tape thinking:${JSON.stringify(result)}`);
    }
    if (result.sending) throw new Error("Phase-B 完成后仍在发送");
    if (result.unpublished) throw new Error("Phase-B 精确 assistant 不应是 unpublished 降级");
    await replayRoot.getByText("BROWSER_PHASE_B_LIVE_AG", { exact: false }).waitFor({
      state: "visible",
      timeout: 3000,
    });
    await replayRoot.getByText("BROWSER_PHASE_B_RESET_ANSWER", { exact: true }).waitFor({
      state: "visible",
      timeout: 3000,
    });
    const proofDir = process.env.OC_PHASE_B_PROOF_DIR;
    if (proofDir) {
      await replayRoot.screenshot({ path: join(proofDir, "t55-phase-b-replay.png") });
      await page.screenshot({ path: join(proofDir, "t55-phase-b-full.png"), fullPage: true });
    }
  });

  await check(CASE_TITLES.T56, async () => {
    const result = await page.evaluate(() => window.__replayDrive.runShadowTwoThinkingExact());
    if (result.merged) {
      throw new Error(`T56 两段 thinking 被合并:${JSON.stringify(result)}`);
    }
    if (result.thinkingKeys.length !== 2 || result.thinkingKeys[0] === result.thinkingKeys[1]) {
      throw new Error(`T56 processKey 未逐段区分:${JSON.stringify(result)}`);
    }
    if (!result.thinkingKeys.includes("seg:10:recA") || !result.thinkingKeys.includes("seg:40:recB")) {
      throw new Error(`T56 exact 未分别命中:${JSON.stringify(result)}`);
    }
  });

  await check(CASE_TITLES.T57, async () => {
    const result = await page.evaluate(() => window.__replayDrive.runShadowPermissionReset());
    if (result.shadowEntry !== "live-units") {
      throw new Error(`T57 未命中 live-units 入口:${JSON.stringify(result)}`);
    }
    if (!result.permissionKeptProjected || result.projectedLifecycle !== "live_open") {
      throw new Error(`T57 投影器丢掉 permission 或未进 live_open 槽:${JSON.stringify(result)}`);
    }
    if (!result.shadowNewKeep) {
      throw new Error(`T57 shadow diff 记录投影器丢弃 permission:${JSON.stringify(result)}`);
    }
    // INC-20260903-PENDING-PERMISSION-LOST:旧 owner-reset 路径也必须保留未决 permission。
    if (!result.permissionKeptOld) {
      throw new Error(`T57 旧 reset 路径丢掉未决 permission:${JSON.stringify(result)}`);
    }
  });

  await check(CASE_TITLES.T58, async () => {
    const result = await page.evaluate(() => window.__replayDrive.runShadowDualSlotAndEpoch());
    if (result.dualSlotLive !== 6 || result.dualSlotStubs !== 6) {
      throw new Error(`T58 1MiB×6 双槽失败:${JSON.stringify(result)}`);
    }
    if (result.outOfOrderText !== "AB") {
      throw new Error(`T58 乱序 epoch 回滚正文:${JSON.stringify(result)}`);
    }
    if (result.exactAfterRange !== 1) {
      throw new Error(`T58 Range exact 未收敛:${JSON.stringify(result)}`);
    }
    const needed = ["full", "incremental", "live-units", "durable-frames"];
    const missing = needed.filter((entry) => !result.entriesSampled.includes(entry));
    if (missing.length > 0) {
      throw new Error(`T58 缺入口采样 ${missing.join(",")}:${JSON.stringify(result)}`);
    }
  });

  await check(CASE_TITLES.T50, async () => {
    const result = await page.evaluate(() => window.__replayDrive.runPaperHintUserBubble());
    if (result.text !== "CRISPR 论文") {
      throw new Error(`用户行 text 不是原文:${JSON.stringify(result)}`);
    }
    if (!result.modelText || !result.modelText.includes("【OpenClaude 论文任务系统提示】")) {
      throw new Error(`_modelText 未保留论文提示:${JSON.stringify(result)}`);
    }
    await replayRoot.getByText("CRISPR 论文", { exact: true }).waitFor({ state: "visible", timeout: 3000 });
    const leaked = await replayRoot.getByText("【OpenClaude 论文任务系统提示】").count();
    if (leaked !== 0) {
      throw new Error(`用户气泡泄漏了论文系统提示 count=${leaked}`);
    }
  });

  await check(CASE_TITLES.T51, async () => {
    const result = await page.evaluate(() => window.__replayDrive.runWeiboErrorGuidance());
    if (!result.actionFailed.includes("重新扫码")) {
      throw new Error(`WEIBO_ACTION_FAILED 未提示重新扫码:${JSON.stringify(result)}`);
    }
    if (!result.loginExpired.includes("重新扫码")) {
      throw new Error(`LOGIN_EXPIRED_ACCOUNT 未提示重新扫码:${JSON.stringify(result)}`);
    }
    if (!result.mediaUpload.includes("纯文字")) {
      throw new Error(`WEIBO_WRITE_MEDIA_UPLOAD 未建议纯文字:${JSON.stringify(result)}`);
    }
  });

  await check(CASE_TITLES.T67, async () => {
    await page.evaluate(() => window.__mountProcessCardOwnerProbe());
    const result = await page.evaluate(() => window.__processCardOwner);
    if (JSON.stringify(result.sortIds) !== JSON.stringify(["g", "q", "u", "a"])) {
      throw new Error(`T67 毒序对照丢失(stableSortByTs 应变坏):${JSON.stringify(result)}`);
    }
    if (JSON.stringify(result.repairedIds) !== JSON.stringify(["u", "g", "a", "q"])) {
      throw new Error(`T67 repair 未把过程卡移到所属 user 之后:${JSON.stringify(result)}`);
    }
    if (JSON.stringify(result.mergeIds) !== JSON.stringify(["u", "g", "a", "q"])) {
      throw new Error(`T67 mergeFullServerWins 未自愈:${JSON.stringify(result)}`);
    }
    if (JSON.stringify(result.incrementalIds) !== JSON.stringify(["u", "g", "a", "q"])) {
      throw new Error(`T67 applyServerIncremental 未自愈:${JSON.stringify(result)}`);
    }
    if (JSON.stringify(result.cachedIds) !== JSON.stringify(["g", "q"])) {
      throw new Error(`T67 未覆盖 toStored 剥离 timeline user 的原点:${JSON.stringify(result)}`);
    }
    if (JSON.stringify(result.cacheReloadIds) !== JSON.stringify(["u", "g", "a", "q"])) {
      throw new Error(`T67 正确内存经缓存、重载、full merge 后越过 owner:${JSON.stringify(result)}`);
    }
    if (JSON.stringify(result.recoverIds) !== JSON.stringify([
      "u-first",
      "m-recover-3hev56n0kpyl1",
      "g-recover",
      "a-recover",
    ])) {
      throw new Error(`T67 m-recover owner 贴到了别的 user:${JSON.stringify(result)}`);
    }
    if (JSON.stringify(result.missingOwnerIds) !== JSON.stringify(["g-archived", "u2", "a2"])) {
      throw new Error(`T67 missing owner 被猜到别轮:${JSON.stringify(result)}`);
    }
    if (JSON.stringify(result.serverTapeIds) !== JSON.stringify(["g-server", "u1", "think1", "a1"])) {
      throw new Error(`T67 server tape 相对顺序被改写:${JSON.stringify(result)}`);
    }
    if (JSON.stringify(result.nextUserBoundIds) !== JSON.stringify(["u1", "g1", "a1", "u2"])) {
      throw new Error(`T67 下一 user 上界未生效:${JSON.stringify(result)}`);
    }
    if (!result.cleanUnchanged || !result.idempotent) {
      throw new Error(`T67 正确序被改写或 merge 不幂等:${JSON.stringify(result)}`);
    }
    const poisonKeys = await page.evaluate(() =>
      [...document.querySelectorAll("#process-card-owner-poison [data-chat-virtual-key]")]
        .map((node) => node.getAttribute("data-chat-virtual-key")));
    const repairedKeys = await page.evaluate(() =>
      [...document.querySelectorAll("#process-card-owner-repaired [data-chat-virtual-key]")]
        .map((node) => node.getAttribute("data-chat-virtual-key")));
    const poisonUser = poisonKeys.indexOf("u");
    const poisonGroup = poisonKeys.indexOf("g");
    if (poisonUser < 0 || poisonGroup < 0 || poisonGroup >= poisonUser) {
      throw new Error(`T67 毒序 MessageList 未把子任务渲在 user 前:${JSON.stringify(poisonKeys)}`);
    }
    const repairedUser = repairedKeys.indexOf("u");
    const repairedGroup = repairedKeys.indexOf("g");
    if (repairedUser < 0 || repairedGroup < 0 || repairedGroup <= repairedUser) {
      throw new Error(`T67 修复序 MessageList 用户气泡未在子任务前:${JSON.stringify(repairedKeys)}`);
    }
    await page.getByText("BROWSER_CARD_OWNER_USER", { exact: true }).first().waitFor({
      state: "visible",
      timeout: 3000,
    });
  });


  await check(CASE_TITLES.T69, async () => {
    const liveUrl = "http://127.0.0.1/__openclaude_live_units_viewport__";
    const livePage = await browser.newPage();
    watchRuntimeErrors(livePage, "live-units");
    const previousShot = getScreenshotPage();
    setScreenshotPage(livePage);
    try {
      await livePage.route("**/*", serveBuiltAsset);
      await livePage.route(liveUrl, (route) => route.fulfill({
        status: 200,
        contentType: "text/html",
        body: liveUnitsHtml,
      }));
      await livePage.goto(liveUrl);
      try {
        await livePage.waitForFunction(() => (
          window.__liveUnits.follow.started
          && window.__liveUnits.away.started
          && window.__liveUnits.gesture.started
        ), null, { timeout: 4000 });
      } catch (err) {
        const diag = await livePage.evaluate(() => ({
          hasApi: typeof window.__liveUnits,
          started: window.__liveUnits
            ? Object.fromEntries(Object.entries(window.__liveUnits).map(([k, v]) => [k, Boolean(v?.started)]))
            : null,
          roots: document.querySelectorAll("[data-testid^=\"live-units\"]").length,
          olderMarkers: Object.fromEntries(["follow", "away", "gesture"].map((mode) => [
            mode, document.querySelectorAll(`[data-testid="live-units-${mode}"] [data-find-member="older-${mode}"]`).length,
          ])),
          text: (document.body?.innerText || "").slice(0, 400),
        }));
        throw new Error(`${err.message} diag=${JSON.stringify(diag)}`);
      }

      const initialAnchorText = "已渲染锚点正文\n第二行仍在视口里\n".repeat(6);
      await livePage.waitForFunction((expected) => ["follow", "away", "gesture"].every((mode) => {
        const anchor = document.querySelector(`[data-testid="live-units-${mode}"] [data-find-member="jump-anchor-${mode}"]`);
        const paragraph = anchor?.querySelector("p");
        return paragraph?.textContent === expected.trim();
      }), initialAnchorText, { timeout: 5000 });
      await livePage.evaluate(async () => {
        await document.fonts.ready;
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });

      async function geometry(mode) {
        return livePage.evaluate((which) => {
          const scroller = document.querySelector(`[data-testid="live-units-${which}"]`);
          const anchor = scroller?.querySelector(`[data-find-member="jump-anchor-${which}"]`);
          if (!(scroller instanceof HTMLElement) || !(anchor instanceof HTMLElement)) {
            return { missing: true, mode: which };
          }
          const top = anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
          return {
            missing: false,
            top,
            scrollTop: scroller.scrollTop,
            scrollHeight: scroller.scrollHeight,
            clientHeight: scroller.clientHeight,
            distance: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
            following: window.__liveUnits[which].following(),
            button: [...scroller.querySelectorAll("button")].some((button) => button.textContent?.includes("加载更早的处理步骤")),
          };
        }, mode);
      }
      async function frames() {
        await livePage.evaluate(() => new Promise((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined)));
        }));
      }
      async function growThenPrepend(mode) {
        const beforeHeight = (await geometry(mode)).scrollHeight;
        await livePage.evaluate((which) => window.__liveUnits[which].grow(), mode);
        try {
          await livePage.waitForFunction(({ which, prev }) => {
            const scroller = document.querySelector(`[data-testid="live-units-${which}"]`);
            return scroller instanceof HTMLElement && scroller.scrollHeight > prev + 8;
          }, { which: mode, prev: beforeHeight }, { timeout: 4000 });
        } catch (err) {
          const snap = await geometry(mode);
          const text = await livePage.locator(`[data-testid="live-units-${mode}"]`).innerText();
          throw new Error(`T69 ${mode} 流式增高未反映到 scrollHeight prev=${beforeHeight} now=${JSON.stringify(snap)} text=${text.slice(0, 240)}`);
        }
        await frames();
        const before = await geometry(mode);
        await livePage.evaluate((which) => window.__liveUnits[which].prepend(), mode);
        try {
          await livePage.waitForFunction((which) => {
            const scroller = document.querySelector(`[data-testid="live-units-${which}"]`);
            return Boolean(scroller?.querySelector(`[data-find-member="older-${which}"]`));
          }, mode, { timeout: 4000 });
        } catch (err) {
          const text = await livePage.locator(`[data-testid="live-units-${mode}"]`).innerText();
          throw new Error(`T69 ${mode} 前插未进 DOM text=${text.slice(0, 300)}`);
        }
        await frames();
        const after = await geometry(mode);
        return { before, after };
      }

      const follow = await growThenPrepend("follow");
      const followDelta = follow.after.top - follow.before.top;
      console.log(`[T69 follow] ${JSON.stringify({ before: follow.before, after: follow.after, delta: followDelta })}`);
      if (follow.before.missing || follow.after.missing) {
        throw new Error(`T69 贴底锚点没有真实几何: ${JSON.stringify(follow)}`);
      }
      // Chromium lays the prepended block on a fractional pixel. The fixed build
      // stays pinned (distance 0) and the anchor moves by a fraction of a pixel;
      // the pre-fix build moves it by the whole prepend (~190px). 1px still
      // separates those and matches the subpixel slack already used by TOUCH_MIN.
      if (Math.abs(followDelta) > 1) {
        throw new Error(`T69 贴底前插位移 ${followDelta.toFixed(2)}px，应 ≤1px; ${JSON.stringify(follow)}`);
      }
      if (follow.after.following !== true) {
        throw new Error(`T69 贴底补页后跟随被清掉: ${JSON.stringify(follow.after)}`);
      }
      if (!(follow.after.distance < 2)) {
        throw new Error(`T69 贴底补页后离开了底部: ${JSON.stringify(follow.after)}`);
      }
      if (!(follow.after.scrollHeight > follow.before.scrollHeight + 20)) {
        throw new Error(`T69 贴底 scrollHeight 没有随前插变高: ${JSON.stringify(follow)}`);
      }
      if (follow.after.button) throw new Error("T69 贴底仍出现手动加载更早按钮");

      const away = await growThenPrepend("away");
      const awayDelta = away.after.top - away.before.top;
      console.log(`[T69 away] ${JSON.stringify({ before: away.before, after: away.after, delta: awayDelta })}`);
      if (away.before.missing || away.after.missing) {
        throw new Error(`T69 离底锚点没有真实几何: ${JSON.stringify(away)}`);
      }
      if (Math.abs(awayDelta) > 1) {
        throw new Error(`T69 离底前插位移 ${awayDelta.toFixed(2)}px，应 ≤1px; ${JSON.stringify(away)}`);
      }
      if (away.after.button) throw new Error("T69 离底仍出现手动加载更早按钮");
      if (away.after.following !== false) {
        throw new Error(`T69 离底补页后被拉回跟随: ${JSON.stringify(away.after)}`);
      }
      if (!(away.after.scrollHeight > away.before.scrollHeight + 20)) {
        throw new Error(`T69 离底 scrollHeight 没有随前插变高: ${JSON.stringify(away)}`);
      }

      await livePage.evaluate(() => window.__liveUnits.gesture.grow());
      await frames();
      const gestureScroller = livePage.getByTestId("live-units-gesture");
      await gestureScroller.hover();
      await gestureScroller.evaluate((node) => {
        node.dispatchEvent(new WheelEvent("wheel", { deltaY: -140, bubbles: true, cancelable: true }));
        if (!(node instanceof HTMLElement)) return;
        node.scrollTop = Math.max(0, node.scrollTop - 120);
        node.dispatchEvent(new Event("scroll", { bubbles: true }));
      });
      await livePage.waitForTimeout(280);
      const gestured = await geometry("gesture");
      if (gestured.following !== false) {
        throw new Error(`T69 上滑后仍在跟随: ${JSON.stringify(gestured)}`);
      }
      await livePage.evaluate(() => window.__liveUnits.gesture.prepend());
      await livePage.waitForFunction(() => Boolean(
        document.querySelector('[data-testid="live-units-gesture"] [data-find-member="older-gesture"]'),
      ), null, { timeout: 4000 });
      await frames();
      await livePage.waitForTimeout(280);
      const gestureAfter = await geometry("gesture");
      const gestureDelta = gestureAfter.top - gestured.top;
      console.log(`[T69 gesture] ${JSON.stringify({ before: gestured, after: gestureAfter, delta: gestureDelta })}`);
      if (gestureAfter.following !== false) {
        throw new Error(`T69 上滑手势后补页结束又恢复了跟随: ${JSON.stringify(gestureAfter)}`);
      }
      if (gestureAfter.missing || gestured.missing) {
        throw new Error(`T69 手势锚点没有真实几何: ${JSON.stringify({ before: gestured, after: gestureAfter })}`);
      }
      if (Math.abs(gestureDelta) > 1) {
        throw new Error(`T69 上滑后前插位移 ${gestureDelta.toFixed(2)}px，应 ≤1px; ${JSON.stringify({ before: gestured, after: gestureAfter })}`);
      }
      if (gestureAfter.button) throw new Error("T69 手势场景出现手动加载更早按钮");
    } finally {
      setScreenshotPage(previousShot);
      await livePage.close();
    }
  });

  await check(CASE_TITLES.T72, async () => {
    const result = await page.evaluate(() => window.__replayDrive.runResumeReplayCompletion());
    if (
      result.settledMs === null || result.settledMs > 1000 ||
      result.syncCalls < 1 ||
      result.textLength !== result.expectedLength ||
      result.domStartCount !== 1 || result.domEndCount !== 1
    ) {
      throw new Error(`重放积压中的完成帧没有立即收口/对账:${JSON.stringify(result)}`);
    }
  });

  await check(CASE_TITLES.T20, async () => {
    const alive = await page.evaluate(() => ({
      root: Boolean(document.querySelector("#root")),
      roots: document.querySelectorAll("[id$='-root']").length,
    }));
    if (!alive.root) throw new Error("主 harness #root 已消失(预览用例摧毁了共享页面)");
    if (alive.roots < 10) throw new Error(`主 harness 挂载根节点只剩 ${alive.roots} 个,应 ≥10`);
  });
}
