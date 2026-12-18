export async function runConnectorsPaymentsAndRecoverySuite(ctx) {
  const {
    check,
    browser,
    page,
    DEFAULT_VIEWPORT,
    paymentHtml,
    weiboWorkerSource,
    readWeiboWorkerRegex,
    watchRuntimeErrors,
    serveBuiltAsset,
    weiboRelinkHttp,
    communityTutorialHttp,
    primaryComposer,
    replayRoot,
    replayMarkers,
    waitForReplay,
    setScreenshotPage,
  } = ctx;

  // ── T26 微博登录页二维码挑战判定 ────────────────────────────────────────────
  // 生产事故发生在真登录 DOM:二维码已经出现,但同页普通“验证码登录/获取验证码”标签
  // 被宽泛风险词误判,worker 随即发 failed,二维码在下一次 UI poll 前被清掉。这里从
  // production worker 源码读取同一组正则,用真 Chromium DOM 同时锁住正常页与挑战页。
  const weiboProofPage = await browser.newPage();
  watchRuntimeErrors(weiboProofPage, "weibo-qr-proof");
  await weiboProofPage.route("https://v2.qr.weibo.cn/**", (route) => route.fulfill({
    status: 200,
    contentType: "image/png",
    body: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    ),
  }));
  await check("T26 微博标准登录页二维码与普通验证码标签共存时不被误判挑战", async () => {
    setScreenshotPage(weiboProofPage);
    if (!weiboWorkerSource.includes(".replace(NORMAL_LOGIN_VERIFICATION_TEXT, '')")) {
      throw new Error("微博 worker 未在风险判断前移除精确普通登录标签");
    }
    const normal = readWeiboWorkerRegex("NORMAL_LOGIN_VERIFICATION_TEXT");
    const risk = readWeiboWorkerRegex("RISK_TEXT");
    await weiboProofPage.setContent(`
      <main>
        <button>验证码登录</button>
        <button>获取验证码</button>
        <img alt="微博登录二维码" src="https://v2.qr.weibo.cn/inf/gen?test=1">
      </main>
    `);
    const ordinary = await weiboProofPage.evaluate(({ normal, risk }) => {
      const text = (document.body.innerText ?? "").replace(
        new RegExp(normal.source, normal.flags),
        "",
      );
      return {
        hasQr: Boolean(document.querySelector('img[src*="v2.qr.weibo.cn/inf/gen"]')),
        challenged: new RegExp(risk.source, risk.flags).test(text),
      };
    }, { normal, risk });
    if (!ordinary.hasQr) throw new Error("标准微博登录 DOM 没有可识别二维码");
    if (ordinary.challenged) throw new Error("普通登录标签仍被误判为挑战");

    await weiboProofPage.setContent(`
      <main>
        <div>请输入图形验证码以完成安全验证</div>
        <img alt="微博登录二维码" src="https://v2.qr.weibo.cn/inf/gen?test=2">
      </main>
    `);
    const challenge = await weiboProofPage.evaluate(({ normal, risk }) => {
      const text = (document.body.innerText ?? "").replace(
        new RegExp(normal.source, normal.flags),
        "",
      );
      return new RegExp(risk.source, risk.flags).test(text);
    }, { normal, risk });
    if (!challenge) throw new Error("真实图形验证码挑战被错误放行");
  });
  await weiboProofPage.close();
  setScreenshotPage(page);

  await check("T33 当前微博账号重新扫码登录不会先解绑旧连接", async () => {
    const connectors = page.locator("#connectors-root");
    // 一级列表只有开关（OCV5-383）：账号在点进「微博」后的详情页里。
    await connectors.getByRole("button", { name: /^微博：.*打开设置$/ }).click({ timeout: 3000 });
    await connectors.getByText("我的微博").waitFor({ state: "visible", timeout: 3000 });
    // 健康账号的「重新扫码登录」收在账号行的「⋯」里（管理中心 f3ae9bad5），行面上不再有按钮。
    if (await connectors.getByRole("button", { name: "重新扫码登录" }).count() !== 0) {
      throw new Error("健康账号的重新扫码登录又出现在行面上");
    }
    await connectors.getByRole("button", { name: "账号「我的微博」的更多操作" }).click();
    await page.getByRole("menu").getByRole("menuitem", { name: "重新扫码登录" }).click();
    const confirmation = page.getByRole("dialog").filter({ hasText: "重新登录「微博」？" });
    await confirmation.getByText(/新扫码成功前会保留当前登录状态/).waitFor({ state: "visible" });
    await confirmation.getByText(/写入能力和免逐次确认/).waitFor({ state: "visible" });
    await confirmation.getByRole("button", { name: "重新扫码登录" }).click();

    const setup = page.getByRole("dialog").filter({ hasText: "重新登录微博" });
    await setup.getByText(/扫码成功前会保留当前登录/).waitFor({ state: "visible" });
    await setup.getByRole("button", { name: "同意并生成二维码" }).click();
    for (let attempt = 0; attempt < 50 && weiboRelinkHttp.starts.length === 0; attempt += 1) {
      await page.waitForTimeout(20);
    }
    if (JSON.stringify(weiboRelinkHttp.starts) !== JSON.stringify([{ acceptTerms: true, accountId: "902" }])) {
      throw new Error(`重新登录请求未精确绑定原账号:${JSON.stringify(weiboRelinkHttp.starts)}`);
    }
    if (weiboRelinkHttp.accountDeletes.length !== 0) {
      throw new Error(`重新登录前错误解绑了旧连接:${weiboRelinkHttp.accountDeletes.join(",")}`);
    }
    await setup.getByRole("button", { name: "取消" }).click();
    await setup.waitFor({ state: "hidden" });
  });

  // ── T28 手机微信支付导航 ───────────────────────────────────────────────────
  // jsdom 能断言 href，却不能证明受信点击后的真导航，也看不到移动首屏是否偷偷请求了
  // PC 二维码。两个独立 context 分别锁住 Safari 与微信 WebView 的真实浏览器分支。
  const paymentHarnessUrl = "http://127.0.0.1/__openclaude_browser_payment__";
  const mobilePaymentContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.5.2 Mobile/15E148 Safari/604.1",
  });
  const mobilePaymentPage = await mobilePaymentContext.newPage();
  watchRuntimeErrors(mobilePaymentPage, "mobile-payment");
  let mobileQrRequests = 0;
  let mobilePaymentPaid = false;
  await mobilePaymentPage.route("**/*", (route, request) => {
    if (request.url() === paymentHarnessUrl) {
      return route.fulfill({ status: 200, contentType: "text/html", body: paymentHtml });
    }
    if (request.url() === "https://pay.xunhupay.com/wechat/browser-proof") {
      mobilePaymentPaid = true;
      return route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>pay</title>" });
    }
    if (request.url() === "http://127.0.0.1/api/payment/orders/browser-order-1") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          data: {
            order_no: "browser-order-1",
            status: mobilePaymentPaid ? "paid" : "pending",
            amount_cents: "3800",
            credits: "4000",
            expires_at: "2099-01-01T00:00:00.000Z",
            paid_at: mobilePaymentPaid ? "2026-08-03T00:00:00.000Z" : null,
            created_at: "2026-08-03T00:00:00.000Z",
            provider: "hupijiao",
          },
        }),
      });
    }
    if (request.url() === "https://pay.test/mobile-should-not-load.png") {
      mobileQrRequests += 1;
      return route.fulfill({ status: 200, contentType: "image/png", body: Buffer.alloc(0) });
    }
    return serveBuiltAsset(route, request);
  });
  await mobilePaymentPage.goto(paymentHarnessUrl);

  const wechatPaymentContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 MicroMessenger/8.0.60",
  });
  const wechatPaymentPage = await wechatPaymentContext.newPage();
  watchRuntimeErrors(wechatPaymentPage, "wechat-payment");
  let wechatExternalRequests = 0;
  await wechatPaymentPage.route("**/*", (route, request) => {
    if (request.url() === paymentHarnessUrl) {
      return route.fulfill({ status: 200, contentType: "text/html", body: paymentHtml });
    }
    if (request.url().startsWith("https://pay.xunhupay.com/") || request.url().startsWith("https://pay.test/")) {
      wechatExternalRequests += 1;
      return route.fulfill({ status: 404, contentType: "text/plain", body: "unexpected payment request" });
    }
    return serveBuiltAsset(route, request);
  });
  await wechatPaymentPage.goto(paymentHarnessUrl);

  await check("T28 iPhone 支付跳 mobile_url，微信 WebView 不误导航", async () => {
    setScreenshotPage(mobilePaymentPage);
    if (await mobilePaymentPage.getByRole("img", { name: "微信支付二维码" }).count()) {
      throw new Error("iPhone Safari 首屏仍挂载了 PC 二维码");
    }
    if (mobileQrRequests !== 0) {
      throw new Error(`iPhone Safari 首屏请求了 PC 二维码 ${mobileQrRequests} 次`);
    }
    await Promise.all([
      mobilePaymentPage.waitForURL("https://pay.xunhupay.com/wechat/browser-proof"),
      mobilePaymentPage.getByRole("link", { name: "前往微信支付" }).click(),
    ]);
    // 虎皮椒 return_url 会让同一 tab 重新加载站点；sessionStorage 必须跨这次 document
    // 重建恢复订单，而不是依赖离站前仍在内存里的 React state / timer。
    await mobilePaymentPage.goto(paymentHarnessUrl);
    await mobilePaymentPage.getByTestId("payment-recovery-paid").waitFor({
      state: "visible",
      timeout: 5000,
    });
    if (await mobilePaymentPage.evaluate(() => sessionStorage.getItem("openclaude_pending_order"))) {
      throw new Error("支付确认后 sessionStorage pending 订单未清理");
    }

    setScreenshotPage(wechatPaymentPage);
    if (await wechatPaymentPage.getByRole("img", { name: "微信支付二维码" }).count()) {
      throw new Error("微信 WebView 挂载了 PC 二维码");
    }
    if (await wechatPaymentPage.getByRole("link", { name: "前往微信支付" }).count()) {
      throw new Error("微信 WebView 暴露了手机支付链接");
    }
    if (await wechatPaymentPage.getByTestId("mobile-payment-link").count()) {
      throw new Error("微信 WebView 暴露了手机支付链接");
    }
    await wechatPaymentPage.getByTestId("wechat-copy-payment-link").waitFor({
      state: "visible",
      timeout: 3000,
    });
    await wechatPaymentPage.getByTestId("wechat-payment-browser-hint").waitFor({
      state: "visible",
      timeout: 3000,
    });
    await wechatPaymentPage.getByText("在系统浏览器打开后自动恢复本次订单").waitFor({
      state: "visible",
      timeout: 3000,
    });
    const wechatUrlBefore = wechatPaymentPage.url();
    await wechatPaymentPage.getByTestId("wechat-copy-payment-link").click();
    if (wechatPaymentPage.url() !== wechatUrlBefore) {
      throw new Error(`微信 WebView 点击复制链接后发生导航: ${wechatPaymentPage.url()}`);
    }
    if (wechatPaymentPage.url().includes("pay.xunhupay.com")) {
      throw new Error("微信 WebView 误导航到 mobile_url");
    }
    if (wechatExternalRequests !== 0) {
      throw new Error(`微信 WebView 发生了 ${wechatExternalRequests} 次外部请求`);
    }
  });
  await mobilePaymentContext.close();
  await wechatPaymentContext.close();
  setScreenshotPage(page);

  await check("T29 自动恢复统一显示模型繁忙正在重试；重试成功保持实时可见", async () => {
    const cmid = await page.evaluate(() => window.__replayDrive.openTurn());
    if (typeof cmid !== "string" || !cmid.startsWith("m-")) {
      throw new Error(`重试证明轮未铸出 clientMessageId: ${JSON.stringify(cmid)}`);
    }
    await waitForReplay((state) => state.sending, "重试证明轮没有进入真实发送态");
    await page.evaluate(() => window.__replayDrive.pushRetryStatus());
    // W3:统一的重试提示改为极简行内态「正在自动重试」;服务端给了实际上限时才渲染进度点与 `n/N`。
    await replayRoot.getByTestId("automatic-retry-status").getByText("正在自动重试", { exact: true }).waitFor({
      state: "visible",
      timeout: 3000,
    });
    // OCV5-523: one shared retry activity, no attempt counter or error card.
    if (await replayRoot.getByText(/\d+\/10/).count()) {
      throw new Error("自动重试期间不应显示重试计数");
    }
    if (await replayRoot.getByText(replayMarkers.retryControl, { exact: true }).count()) {
      throw new Error("自动恢复控制 user 行重新显示为聊天气泡");
    }
    if (await replayRoot.getByText(replayMarkers.retryIntermediateError, { exact: true }).count()) {
      throw new Error("自动恢复中间错误重新显示为聊天气泡");
    }
    if (await replayRoot.getByLabel("生成中").count() !== 1) {
      throw new Error("真实时间线没有且仅有一行自动重试活动 UI");
    }
    if (await replayRoot.getByText(/2\/3|服务重启|连接中断|请重新发送/).count()) {
      throw new Error("自动重试活动行泄漏旧预算或第二种错误 UI");
    }
    await page.evaluate(() => window.__replayDrive.pushRetrySuccess());
    await replayRoot.getByText(replayMarkers.retrySuccess, { exact: true }).waitFor({
      state: "visible",
      timeout: 3000,
    });
    await waitForReplay((state) => !state.sending, "重试成功终帧没有结束发送态");
    if (await replayRoot.getByText(/并发会话已达上限|concurrent limit|API Error: 429/).count()) {
      throw new Error("已恢复的中间 API 错误仍渲染为终态红卡");
    }
  });

  await check("T46 Codex 等待用户回答保持人类等待态，不显示模型卡住或自动免单", async () => {
    const cmid = await page.evaluate(() => window.__replayDrive.openTurn());
    if (typeof cmid !== "string" || !cmid.startsWith("m-")) {
      throw new Error(`等待用户证明轮未铸出 clientMessageId: ${JSON.stringify(cmid)}`);
    }
    await page.evaluate(() => window.__replayDrive.pushWaitingForUserStatus());
    await replayRoot.getByText("等待你确认后继续", { exact: true }).waitFor({
      state: "visible",
      timeout: 3000,
    });
    if (await replayRoot.getByText(/无新数据|处理时间较长|自动免单/).count()) {
      throw new Error("等待用户状态被渲染成模型卡住或免单");
    }
    await page.evaluate(() => window.__replayDrive.pushRetrySuccess());
    await waitForReplay((state) => !state.sending, "等待用户证明轮没有被 final 正常收尾");
  });

  await check("T48 引擎冷启动阶段显示准备中文案，首内容清除且终态不粘", async () => {
    const cmid = await page.evaluate(() => window.__replayDrive.openTurn());
    if (typeof cmid !== "string" || !cmid.startsWith("m-")) {
      throw new Error(`引擎启动证明轮未铸出 clientMessageId: ${JSON.stringify(cmid)}`);
    }
    try {
      await page.evaluate(() => window.__replayDrive.pushEngineStartupStatus("engine_starting"));
      // OCV5-846 / TurnActivity: engine_starting/engine_resuming 统一使用精简温和文案「正在准备」，不暴露底层引擎术语也不误标思考中。
      await replayRoot.getByText(/正在准备/).waitFor({ state: "visible", timeout: 3000 });
      if (await replayRoot.getByLabel("生成中").getByText(/思考中|无新数据|深度思考|启动引擎/).count()) {
        throw new Error("引擎启动期活动行被误标成思考中/卡住或泄漏引擎术语");
      }
      await page.evaluate(() => window.__replayDrive.pushEngineStartupStatus("engine_resuming"));
      await replayRoot.getByText(/正在准备/).waitFor({ state: "visible", timeout: 3000 });
      if (await replayRoot.getByLabel("生成中").getByText(/恢复会话|思考中|深度思考/).count()) {
        throw new Error("会话恢复期活动行被误标成思考中或泄漏恢复会话术语");
      }
    } finally {
      await page.evaluate(() => window.__replayDrive.pushRetrySuccess());
      await waitForReplay((state) => !state.sending, "引擎启动证明轮没有被 final 正常收尾");
    }
    if (await replayRoot.getByText(/正在准备|正在启动引擎|正在恢复会话/).count()) {
      throw new Error("终态后引擎启动文案仍粘在时间线上");
    }
  });

  await check("T74 stale engine starting after resume shows an honest label; detached snapshot then live frame", async () => {
    // INC-20261028-STALE-ENGINE-STARTING:商业 uid 4 手机切后台 19 分钟,切回时活动行曾卡在启动态。
    const cmid = await page.evaluate(() => window.__replayDrive.openTurn());
    if (typeof cmid !== "string" || !cmid.startsWith("m-")) {
      throw new Error(`切回证明轮未铸出 clientMessageId: ${JSON.stringify(cmid)}`);
    }
    const activity = replayRoot.getByLabel("生成中");
    try {
      await page.evaluate(() => window.__replayDrive.pushEngineStartupStatus("engine_starting"));
      await activity.getByText(/正在准备/).waitFor({ state: "visible", timeout: 3000 });
      await page.evaluate(() => window.__replayDrive.ageTurnClock(1_163_000));
      await activity.getByText(/处理时间较长，仍在思考中/).waitFor({ state: "visible", timeout: 3000 });
      if (await activity.getByText(/正在准备|启动引擎|无新数据/).count()) {
        throw new Error("切回时启动态已过期,活动行仍显示启动文案或焦虑文案");
      }
      await page.evaluate(() => window.__replayDrive.pushDetachedSnapshot(null));
      await activity.getByText(/正在后台处理中/).waitFor({ state: "visible", timeout: 3000 });
      if (await activity.getByText(/正在准备|启动引擎/).count()) {
        throw new Error("hello detached 快照后仍显示启动文案");
      }
      await page.evaluate(() => window.__replayDrive.pushModelThinking(true));
      await activity.getByText(/深度思考中/).waitFor({ state: "visible", timeout: 3000 });
      if (await activity.getByText(/正在后台处理中|后台运行中|正在准备|启动引擎/).count()) {
        throw new Error("新帧到达后 detached / 启动文案仍粘着");
      }
      await page.evaluate(() => window.__replayDrive.pushModelThinking(false));
    } finally {
      await page.evaluate(() => window.__replayDrive.pushRetrySuccess());
      await waitForReplay((state) => !state.sending, "切回证明轮没有被 final 正常收尾");
    }
    if (await replayRoot.getByText(/正在准备|正在启动引擎|正在后台处理中|后台运行中|深度思考中/).count()) {
      throw new Error("终态后启动/后台/思考文案仍粘在时间线上");
    }
  });

  await check("T70 empty thinking clears engine starting and shows deep thinking", async () => {
    // INC-20261007-ENGINE-STARTING-THINKING:Box Opus 最高档思考 ~150s 且思考正文为空,活动行不得一直挂启动态。
    const cmid = await page.evaluate(() => window.__replayDrive.openTurn());
    if (typeof cmid !== "string" || !cmid.startsWith("m-")) {
      throw new Error(`模型思考证明轮未铸出 clientMessageId: ${JSON.stringify(cmid)}`);
    }
    try {
      await page.evaluate(() => window.__replayDrive.pushEngineStartupStatus("engine_starting"));
      await replayRoot.getByText(/正在准备/).waitFor({ state: "visible", timeout: 3000 });
      await page.evaluate(() => window.__replayDrive.pushModelThinking(true));
      const activity = replayRoot.getByLabel("生成中");
      await activity.getByText(/深度思考中/).waitFor({ state: "visible", timeout: 3000 });
      if (await replayRoot.getByText(/正在准备|正在启动引擎/).count()) {
        throw new Error("模型已开始思考,活动行仍挂着启动文案");
      }
      if (await activity.getByText(/无新数据|执行操作/).count()) {
        throw new Error("思考态被渲染成卡住或工具动作");
      }
      await page.evaluate(() => window.__replayDrive.pushModelThinking(false));
      await page.waitForFunction(
        () => !/深度思考中|执行操作/.test(document.querySelector('[aria-label="生成中"]')?.textContent ?? ""),
        null,
        { timeout: 3000 },
      );
    } finally {
      await page.evaluate(() => window.__replayDrive.pushRetrySuccess());
      await waitForReplay((state) => !state.sending, "模型思考证明轮没有被 final 正常收尾");
    }
    if (await replayRoot.getByText(/正在准备|正在启动引擎|深度思考中/).count()) {
      throw new Error("终态后启动/思考文案仍粘在时间线上");
    }
  });

  await check("T35 Composer 是唯一 Stop 入口，停止结算中原按钮禁用且不重复提交", async () => {
    await page.evaluate(() => window.__setComposerState(true, false));
    const stop = primaryComposer.getByRole("button", { name: "停止", exact: true });
    await stop.waitFor({ state: "visible", timeout: 3000 });
    if (await primaryComposer.getByRole("button", { name: /停止/ }).count() !== 1) {
      throw new Error("活动轮或消费提醒出现了多个 Stop 控件");
    }
    const before = await page.evaluate(() => window.__composerStops);
    await stop.click();
    const after = await page.evaluate(() => window.__composerStops);
    if (after !== before + 1) throw new Error(`Composer Stop 未精确提交一次:${before}→${after}`);

    await page.evaluate(() => window.__setComposerState(true, true));
    const stopping = primaryComposer.getByRole("button", { name: "正在停止", exact: true });
    await stopping.waitFor({ state: "visible", timeout: 3000 });
    if (!(await stopping.isDisabled())) throw new Error("Stop 结算中 Composer 控件仍可重复点击");
    if (await primaryComposer.getByRole("button", { name: /停止/ }).count() !== 1) {
      throw new Error("Stop 结算中仍残留第二个可操作停止入口");
    }
    await page.evaluate(() => window.__setComposerState(false, false));
  });

  await check("T30 视频任务中心持久排队、实时进度与跨 worker 取消终态", async () => {
    const drawer = page.getByRole("dialog", { name: "视频任务中心", exact: true });
    const job = drawer.locator("article").filter({ has: page.getByText("BROWSER_MEDIA_TASK", { exact: true }) });
    const cancelRequests = [];
    const onCancelRequest = (request) => {
      if (request.method() === "POST" &&
        request.url().endsWith("/api/media-generation/jobs/33333333-3333-4333-8333-333333333333/cancel")) {
        cancelRequests.push(request);
      }
    };
    page.on("request", onCancelRequest);
    try {
      await page.evaluate(() => window.__openMediaTask(true));
      await job.getByText("BROWSER_MEDIA_TASK", { exact: true }).waitFor({ state: "visible", timeout: 5000 });
      // 审计 M-05：与 status 同义的 phase（queued/canceled）不再重复拼在状态后面，原始 phase 只留在 title 里排障。
      await job.getByText("排队中", { exact: true }).waitFor({ state: "visible" });
      if (await job.getByText(/· queued/).count()) {
        throw new Error("任务状态行仍把协议 phase 枚举原样拼给用户");
      }
      await page.evaluate(() => window.__pushMediaJob({
        id: "33333333-3333-4333-8333-333333333333",
        requestId: "browser-media-request",
        kind: "h3_generate",
        resourceClass: "gpu-h3",
        status: "running",
        phase: "sampling",
        prompt: "BROWSER_MEDIA_TASK",
        sessionId: null,
        projectId: null,
        projectShotId: null,
        currentStep: 7,
        totalSteps: 20,
        queuePosition: null,
        resultUrl: null,
        resultSha256: null,
        resultSize: null,
        errorCode: null,
        errorMessage: null,
        createdAt: "2026-08-05T00:00:00.000Z",
        updatedAt: "2026-08-05T00:00:01.000Z",
      }));
      await job.getByText("7/20", { exact: true }).waitFor({ state: "visible" });
      await job.getByText("生成中 · 正在生成画面", { exact: true }).waitFor({ state: "visible", timeout: 3000 });
      // 审计 M-06：取消是不可逆操作，先弹确认层；「再想想」不发请求，「取消任务」才发且只发一次。
      // exact:true:同页 #interrupted-tool-status-root 的工具卡表头可及名含「已取消」(tools T-22 起
      // 表头可及名 = 标签 + 摘要 + 状态),子串匹配会撞成 strict mode violation。
      await job.getByRole("button", { name: "取消", exact: true }).click();
      const confirmDialog = page.getByRole("dialog", { name: "取消这个视频任务？" });
      await confirmDialog.waitFor({ state: "visible", timeout: 3000 });
      await confirmDialog.getByRole("button", { name: "再想想" }).click();
      await confirmDialog.waitFor({ state: "hidden", timeout: 3000 });
      await page.waitForTimeout(300);
      if (cancelRequests.length !== 0) throw new Error("「再想想」不该发出取消请求");

      await job.getByRole("button", { name: "取消", exact: true }).click();
      await confirmDialog.waitFor({ state: "visible", timeout: 3000 });
      const canceled = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          response.url().endsWith("/api/media-generation/jobs/33333333-3333-4333-8333-333333333333/cancel"),
        { timeout: 5000 },
      );
      await confirmDialog.getByRole("button", { name: "取消任务" }).click();
      const response = await canceled;
      if (!response.ok()) throw new Error(`取消响应失败: ${response.status()}`);
      const receipt = await response.json();
      if (receipt.job?.id !== "33333333-3333-4333-8333-333333333333" || receipt.job?.status !== "canceled") {
        throw new Error(`取消响应未确认目标任务终态: ${JSON.stringify(receipt)}`);
      }
      const request = response.request();
      if (request.postData() !== "{}") throw new Error(`取消请求体漂移: ${request.postData()}`);
      // M-05 起状态行不再拼协议 phase(原「已取消 · canceled」),只剩「已取消」。
      await job.getByText("已取消", { exact: true }).waitFor({ state: "visible", timeout: 3000 });
      if (cancelRequests.length !== 1) throw new Error(`取消请求应只发一次，实际 ${cancelRequests.length} 次`);
      if (await job.getByRole("button", { name: "取消", exact: true }).count()) {
        throw new Error("跨 worker 取消已终态后仍显示可重复取消入口");
      }
    } finally {
      page.off("request", onCancelRequest);
      const confirmation = page.getByRole("dialog", { name: "取消这个视频任务？", exact: true });
      if (await confirmation.isVisible()) {
        await confirmation.getByRole("button", { name: "再想想", exact: true }).click();
        await confirmation.waitFor({ state: "hidden", timeout: 3000 });
      }
      if (await drawer.isVisible()) {
        await drawer.getByRole("button", { name: "关闭视频任务", exact: true }).click();
        await drawer.waitFor({ state: "hidden", timeout: 3000 });
      }
    }
  });

  await check("T31 journal page1→WS N→page2(N)：已响应思考/工具/正文各恰好一次", async () => {
    const result = await page.evaluate(() => window.__replayDrive.runDurableOverlap());
    if (
      result.thinkingCount !== 1 ||
      result.toolCount !== 1 ||
      result.answerCount !== 1 ||
      result.cursor !== 2 ||
      JSON.stringify(result.requests) !== JSON.stringify(["0", "1", "2", "2"])
    ) {
      throw new Error(`durable hydration 重复/丢失:${JSON.stringify(result)}`);
    }
    const thinkingHeader = replayRoot.getByRole("button", { name: /思考|已思考/ }).first();
    await thinkingHeader.waitFor({ state: "visible", timeout: 3000 });
    await thinkingHeader.click();
    await replayRoot.getByText(result.markers.thinking, { exact: false }).waitFor({
      state: "visible",
      timeout: 3000,
    });
    const toolButton = replayRoot.getByRole("button", { name: /执行 Shell|exec_command/ }).first();
    await toolButton.waitFor({ state: "visible", timeout: 3000 });
    await toolButton.click();
    await replayRoot.getByText(result.markers.toolOutput, { exact: true }).waitFor({
      state: "visible",
      timeout: 3000,
    });
    await replayRoot.getByText(result.markers.answer, { exact: true }).waitFor({
      state: "visible",
      timeout: 3000,
    });
    const toolRows = replayRoot
      .locator("[data-chat-virtual-key]")
      .filter({ hasText: result.markers.toolOutput });
    if (await toolRows.count() !== 1) {
      throw new Error("durable hydration 工具卡重复渲染");
    }
    if (await replayRoot.getByText(result.markers.answer, { exact: true }).count() !== 1) {
      throw new Error("durable hydration 正文重复渲染");
    }
  });

  await check("T32 durable error replay：用户 Stop 不上报，历史非尾错误不触发同步循环", async () => {
    const result = await page.evaluate(() => window.__replayDrive.runDurableErrorReplay());
    if (
      result.stopReports !== 0 ||
      result.stopSyncs !== 0 ||
      result.stopStatusCount !== 0 ||
      result.stopAlertCount !== 0 ||
      result.stopRetryCount !== 0 ||
      result.stopCancelledCopyCount !== 0 ||
      result.historicalReports !== 0 ||
      result.historicalSyncs !== 0 ||
      result.historicalDecision !== false
    ) {
      throw new Error(`durable error replay 未收敛:${JSON.stringify(result)}`);
    }
  });

  await check("T71 INC-20261015-LIVE-FENCE-TRIM-REPLAY: a long answer replayed after a cursor reset is shown once", async () => {
    const result = await page.evaluate(() => window.__replayDrive.runLongAnswerFenceReplay());
    const expected = "BROWSER_FENCE_ANSWER_START ".length + (result.deltas - 2) + " BROWSER_FENCE_ANSWER_END".length;
    if (
      result.firstLength !== expected ||
      result.replayLength !== expected ||
      result.startCount !== 1 || result.endCount !== 1 ||
      result.domStartCount !== 1 || result.domEndCount !== 1
    ) {
      throw new Error(`长回答重放后正文重复:${JSON.stringify({ expected, ...result })}`);
    }
  });

  await check("T73 INC-20261015-COLDSTART-QUEUED-THINKING: a queued message shows the connection state until the server admits it", async () => {
    const root = page.locator("#cold-start-queue-root");
    const row = root.getByLabel("生成中");
    const noThinking = async (why) => {
      if (await root.getByText(/思考中/).count()) throw new Error(why);
    };
    try {
      await page.evaluate(() => window.__coldStartDrive.connectWithoutRelay());
      await page.evaluate(() => window.__coldStartDrive.send());
      await row.getByText("正在连接服务… · 1 条待发送", { exact: true }).waitFor({ state: "visible", timeout: 3000 });
      await noThinking("消息仍在待发送队列,活动行却显示「思考中」");
      await page.evaluate(() => window.__coldStartDrive.closeStarting());
      await row.getByText("服务启动中，就绪后自动发送 · 1 条待发送", { exact: true }).waitFor({ state: "visible", timeout: 3000 });
      await noThinking("4503 容器启动中,活动行却显示「思考中」");
      const cmid = await page.evaluate(() => window.__coldStartDrive.reconnectReady());
      await row.getByText("正在发送…", { exact: true }).waitFor({ state: "visible", timeout: 3000 });
      await noThinking("服务器尚未确认收到,活动行已显示「思考中」");
      await page.evaluate((id) => window.__coldStartDrive.admit(id), cmid);
      await row.getByText(/思考中/).waitFor({ state: "visible", timeout: 3000 });
    } finally {
      await page.evaluate(() => window.__coldStartDrive.finish());
    }
  });

  await check("T39 刷新跨容器代际恢复：旧高游标不再吞掉新容器实时内容", async () => {
    const result = await page.evaluate(() => window.__replayDrive.runDurableGenerationReset());
    if (
      result.oldProcessCount !== 1 ||
      result.currentProcessCount !== 1 ||
      result.currentAnswerCount !== 1 ||
      result.cursor !== 2 ||
      JSON.stringify(result.requests) !== JSON.stringify(["0", "4"])
    ) {
      throw new Error(`跨容器 durable hydration 未恢复:${JSON.stringify(result)}`);
    }
    const thinkingHeader = replayRoot.getByRole("button", { name: /思考|已思考/ }).last();
    await thinkingHeader.waitFor({ state: "visible", timeout: 3000 });
    await thinkingHeader.click();
    await replayRoot.getByText(result.markers.currentProcess, { exact: true }).waitFor({
      state: "visible",
      timeout: 3000,
    });
    await replayRoot.getByText(result.markers.currentAnswer, { exact: true }).waitFor({
      state: "visible",
      timeout: 3000,
    });
  });

  await check("T37 新会话草稿与历史加载反馈：连续新建不增行，部分内容加载不中断可见性", async () => {
    const root = page.locator("#chat-entry-ux-root");
    await root.getByText("已有会话", { exact: true }).waitFor({ state: "visible", timeout: 3000 });
    const button = root.getByRole("button", { name: "新建会话测试" });
    await button.click();
    await button.click();
    if (await root.getByTestId("new-session-count").textContent() !== "1") {
      throw new Error("连续点击新建制造了额外侧栏占位会话");
    }
    if (await root.getByTestId("new-session-active-state").textContent() !== "blank") {
      throw new Error("新建后没有停留在唯一空白草稿态");
    }

    await root.getByText("PARTIAL_HISTORY_VISIBLE_MESSAGE", { exact: true }).waitFor({
      state: "visible",
      timeout: 3000,
    });
    // OCV5-846: 已有部分真实消息时的后台同步静默合并，不在尾部闪烁假回复骨架（PartialHistorySkeleton → null）。
    if (await root.getByRole("status", { name: "正在加载会话内容" }).count() !== 0) {
      throw new Error("部分历史加载期间不应渲染「正在加载会话内容」尾部假骨架");
    }
    if (await root.getByTestId("partial-history-skeleton").count() !== 0) {
      throw new Error("部分历史加载期间不应渲染 partial-history-skeleton");
    }
  });

  await check("T38 社区教程真浏览器：公开阅读只读，用户投稿进入待审核且移动端不横溢", async () => {
    const root = page.locator("#community-tutorial-root");
    await root.getByText("BROWSER_COMMUNITY_TUTORIAL", { exact: true }).waitFor({
      state: "visible",
      timeout: 3000,
    });
    await root.getByText("BROWSER_COMMUNITY_TUTORIAL", { exact: true }).click();
    await root.getByText("BROWSER_COMMUNITY_DETAIL", { exact: true }).waitFor({
      state: "visible",
      timeout: 3000,
    });
    const unsafeRender = await root.evaluate((element) => ({
      iframes: element.querySelectorAll("iframe").length,
      images: element.querySelectorAll("img").length,
      scriptRan: window.__communityTutorialScriptRan === true,
    }));
    if (unsafeRender.iframes !== 0 || unsafeRender.images !== 0 || unsafeRender.scriptRan) {
      throw new Error(`社区教程正文未保持只读:${JSON.stringify(unsafeRender)}`);
    }

    await root.getByRole("button", { name: "返回探索教程" }).click();
    await root.getByRole("button", { name: "手写教程" }).click();
    await root.getByLabel("标题").fill("BROWSER_SUBMITTED_TITLE");
    await root.getByLabel("摘要").fill("这是一份覆盖真实投稿流程和审核状态的完整摘要。");
    await root.getByLabel("分类").click();
    await page.locator('[role="option"][data-value="research"]').click();
    await root.getByLabel("教程正文").fill(
      "# BROWSER_SUBMITTED_BODY\n\n这是足够长的正文，用于验证所有登录用户都可以提交社区教程并进入管理员审核。",
    );
    await root.getByRole("button", { name: "提交审核" }).click();
    await root.getByText("BROWSER_SUBMITTED_TITLE", { exact: true }).waitFor({
      state: "visible",
      timeout: 3000,
    });
    await root.getByText("待审核", { exact: true }).waitFor({ state: "visible", timeout: 3000 });

    const submission = communityTutorialHttp.submissions.at(-1);
    if (
      submission?.title !== "BROWSER_SUBMITTED_TITLE" ||
      submission?.category !== "research" ||
      !submission?.bodyMarkdown?.includes("BROWSER_SUBMITTED_BODY")
    ) {
      throw new Error(`社区教程投稿 payload 错误:${JSON.stringify(submission)}`);
    }

    await page.setViewportSize({ width: 390, height: 844 });
    const overflows = await root.evaluate((element) => element.scrollWidth > element.clientWidth + 1);
    if (overflows) throw new Error("社区教程在 390px 视口发生横向溢出");
    if (DEFAULT_VIEWPORT) await page.setViewportSize(DEFAULT_VIEWPORT);
  });

  await check("T40 390px 失败轮只有一个保留原任务上下文的继续出口", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    const root = page.locator("#error-ux-root");
    await root.getByText("你是什么模型", { exact: true }).waitFor({ state: "visible", timeout: 3000 });
    const text = await root.textContent() ?? "";
    if (text.includes("发送失败")) throw new Error("用户行仍重复展示发送失败");
    if (text.includes("GPT")) throw new Error("供应商路由名仍暴露给用户");
    if (await root.getByRole("button", { name: "继续", exact: true }).count() !== 1) {
      throw new Error("失败轮没有收敛为唯一继续入口");
    }
    if (await root.getByRole("button", { name: /^(重试|重新尝试|重新发送)$/ }).count() !== 0) {
      throw new Error("失败轮仍提供原任务重发入口");
    }
    // W3:原始错误码只在收起的「技术详情」里,默认视图不出现码和请求 ID。
    const alert = root.getByRole("alert");
    if (await alert.getAttribute("data-notice-tone") !== "attention") {
      throw new Error(`预期错误没有使用 attention 语气的提示:${await alert.getAttribute("data-notice-tone")}`);
    }
    if (await alert.getByTestId("error-tech-details").isVisible()) {
      throw new Error("技术详情默认应收起");
    }
    if (/codex_route_unavailable|请求 ID/.test(await alert.innerText())) {
      throw new Error("默认视图泄漏错误码或请求 ID");
    }
    const overflows = await root.evaluate((element) => element.scrollWidth > element.clientWidth + 1);
    if (overflows) throw new Error("错误轮在 390px 视口发生横向溢出");

    await root.getByRole("button", { name: "继续", exact: true }).click();
    const continuations = await page.evaluate(() => window.__errorUxContinuations);
    if (continuations.length !== 1 || continuations[0].sourceId !== "browser-error-ux-user" ||
        continuations[0].displayText !== "继续" || continuations[0].text === "你是什么模型" ||
        !continuations[0].text.includes("你是什么模型") ||
        !continuations[0].text.includes("不要重新执行已经完成的步骤")) {
      throw new Error(`继续没有精确保留原任务上下文:${JSON.stringify(continuations)}`);
    }
    if (DEFAULT_VIEWPORT) await page.setViewportSize(DEFAULT_VIEWPORT);
  });
}
