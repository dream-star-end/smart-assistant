export async function runCardsAndReplayCoreSuite(ctx) {
  const {
    check,
    browser,
    page,
    DEFAULT_VIEWPORT,
    TOUCH_MIN,
    toolTouchHtml,
    watchRuntimeErrors,
    serveBuiltAsset,
    primaryComposer,
    replayRoot,
    replayMarkers,
    EXPECTED_TIMELINE_ROLES,
    waitForReplay,
  } = ctx;

  await check("T11 direct-timeline 思考完成后自动折叠且可完整展开", async () => {
    const root = page.locator("#timeline-thinking-root");
    const body = root.getByText("EXACT_LIVE_TIMELINE_THINKING");
    await body.waitFor({ state: "visible", timeout: 3000 });
    await root.getByRole("button", { name: "思考过程" }).waitFor({ state: "visible", timeout: 3000 });

    await page.evaluate(() => window.__completeTimelineThinking());

    await body.waitFor({ state: "hidden", timeout: 3000 });
    const completed = root.getByRole("button", { name: /已思考/ });
    await completed.waitFor({ state: "visible", timeout: 3000 });
    await completed.click();
    await body.waitFor({ state: "visible", timeout: 3000 });
  });

  // 卡片可见按钮的**正向**结构不变量。
  // 过去这里是 `getByRole('button', { name: '查看原始完整记录' }).count() === 0` 的缺席断言:
  // 那条文案早已从产品里删干净(2026-07-26 核实 packages/web-react/src 只剩测试文件提到它),
  // 断言恒真;文案一改名就更是四条同时静默失效。改成"卡内可见按钮名单恰好等于白名单":
  // 冗余入口回归 → 名单多出一项 → 红;入口改名重现 → 同样多出一项 → 红。
  async function visibleButtonNames(scopeSelector) {
    return page.evaluate((selector) => {
      const scope = document.querySelector(selector);
      if (!scope) throw new Error(`缺少挂载根 ${selector}`);
      // 可及名按 accname 优先级取:aria-labelledby(工具卡表头,tools 审计 T-22 起) > aria-label > 文本。
      const nameOf = (node) => {
        const labelledBy = node.getAttribute("aria-labelledby");
        if (labelledBy) {
          return labelledBy
            .split(/\s+/)
            .map((id) => document.getElementById(id)?.textContent ?? "")
            .join(" ");
        }
        return node.getAttribute("aria-label") ?? node.textContent ?? "";
      };
      return Array.from(scope.querySelectorAll("button"))
        .filter((node) => node.getClientRects().length > 0)
        .map((node) => nameOf(node).replace(/\s+/g, " ").trim());
    }, scopeSelector);
  }
  async function assertVisibleButtonSet(scopeSelector, expected, label) {
    const actual = await visibleButtonNames(scopeSelector);
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(`${label} 可见按钮名单漂移:实际=${JSON.stringify(actual)} 期望=${JSON.stringify(expected)}`);
    }
  }

  await check("T12 Agent 卡按钮名单恰好为白名单(无冗余原始记录入口)且真实过程可见", async () => {
    const single = page.locator("#single-agent-card-root");
    await single.getByText("SINGLE_AGENT_CARD").click();
    await single.getByText("SINGLE_AGENT_PROCESS_MARKER").waitFor({ state: "visible", timeout: 3000 });
    await assertVisibleButtonSet("#single-agent-card-root", ["SINGLE_AGENT_CARD完成"], "单 Agent 卡");

    const team = page.locator("#team-agent-card-root");
    await team.getByText("团队协作 · 1 个专家").click();
    await team.getByText("TEAM_AGENT_CARD").click();
    await team.getByText("TEAM_AGENT_PROCESS_MARKER").waitFor({ state: "visible", timeout: 3000 });
    await assertVisibleButtonSet(
      "#team-agent-card-root",
      ["团队协作 · 1 个专家✓ 1 完成", "TEAM_AGENT_CARDTEAM_AGENT_GOAL完成"],
      "团队队员卡",
    );

    // 表头可及名 = 标签 + 摘要 + 状态(T-22 起不再是「收起终端详情」);展开态由 aria-expanded 表达。
    await assertVisibleButtonSet("#timeline-agent-root", ["终端 printf exact 完成"], "通用 ToolCard");
  });

  await check("T13 工具卡触控尺寸、键盘交互、渐进列表与移动宽度", async () => {
    const root = page.locator("#tool-card-polish-root");
    const header = root.getByRole("button", { name: /^搜索 AI 市场/ });
    await header.waitFor({ state: "visible", timeout: 3000 });
    if ((await header.getAttribute("aria-expanded")) !== "false") throw new Error("完成态工具卡应默认折叠");
    const box = await header.boundingBox();
    if (!box || box.height < TOUCH_MIN) throw new Error(`工具卡头部高度=${box?.height ?? 0}px，应至少 44px`);

    // exact:true 是必需的:子串匹配下"浏览器能力 1"在展开到 10 条后会同时命中
    // "浏览器能力 10",触发 strict mode violation = 假红。
    await header.focus();
    await header.press("Enter");
    if ((await header.getAttribute("aria-expanded")) !== "true") throw new Error("Enter 后表头 aria-expanded 应为 true");
    await root.getByText("浏览器能力 1", { exact: true }).waitFor({ state: "visible", timeout: 3000 });
    if (await root.getByText("浏览器能力 9", { exact: true }).count() !== 0) {
      throw new Error("市场列表未按需渐进展示");
    }
    // 卡内文字型操作(查看更多 / 展开全部 / 收起…)与表头同一 44px 触控标准(tools 审计 T-08)。
    // Chromium keeps hover:none even after CDP touch emulation is disabled.
    // Never mutate the shared desktop page's media: measure the same real card
    // in an isolated touch context, then prove the desktop contract is intact.
    const more = root.getByRole("button", { name: /查看更多/ });
    await more.waitFor({ state: "visible", timeout: 3000 });
    const touchContext = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
    try {
      const touchPage = await touchContext.newPage();
      watchRuntimeErrors(touchPage, "T13-isolated-touch");
      await touchPage.route("**/*", serveBuiltAsset);
      const touchUrl = "http://127.0.0.1/__openclaude_browser_tool_touch__";
      await touchPage.route(touchUrl, (route) => route.fulfill({ status: 200, contentType: "text/html", body: toolTouchHtml }));
      await touchPage.goto(touchUrl);
      if (!(await touchPage.evaluate(() => matchMedia("(hover:none)").matches))) {
        throw new Error("独立触屏上下文没有启用hover:none");
      }
      const touchRoot = touchPage.locator("#tool-card-polish-root");
      await touchRoot.getByRole("button", { name: /^搜索 AI 市场/ }).click();
      const touchMore = await touchRoot.getByRole("button", { name: /查看更多/ }).boundingBox();
      if (!touchMore || touchMore.height < TOUCH_MIN) {
        throw new Error(`触屏下卡内查看更多高度=${touchMore?.height ?? 0}px，应至少44px`);
      }
    } finally {
      await touchContext.close();
    }
    const desktopMedia = await page.evaluate(() => ({ hover: matchMedia("(hover:hover)").matches, touch: navigator.maxTouchPoints }));
    if (!desktopMedia.hover || desktopMedia.touch !== 0) {
      throw new Error(`T13污染了共享桌面媒体条件: ${JSON.stringify(desktopMedia)}`);
    }
    await more.click();
    await root.getByText("浏览器能力 10", { exact: true }).waitFor({ state: "visible", timeout: 3000 });

    await header.focus();
    await header.press("Space");
    await root.getByText("浏览器能力 1", { exact: true }).waitFor({ state: "hidden", timeout: 3000 });
    const width = await root.evaluate((node) => ({ client: node.clientWidth, scroll: node.scrollWidth }));
    if (width.scroll > width.client) throw new Error(`375px 级工具卡横向溢出:${JSON.stringify(width)}`);
    // 折叠态按钮名单恰好只剩卡头(同 T12:正向名单代替恒真的文案缺席断言)。
    await assertVisibleButtonSet("#tool-card-polish-root", ["搜索 AI 市场 browser 完成"], "美化后的工具卡");
  });

  await check("T36 被中断历史子任务显示已取消，实时未完成子任务仍运行中", async () => {
    const interrupted = page.locator("#interrupted-historical-tool");
    await interrupted.getByText("已取消", { exact: true }).waitFor({ state: "visible", timeout: 3000 });
    if (await interrupted.locator(".animate-spin").count() !== 0) {
      throw new Error("被中断的历史子任务仍显示运行中 spinner");
    }

    const live = page.locator("#live-incomplete-tool");
    await live.getByText("运行中", { exact: true }).waitFor({ state: "attached", timeout: 3000 });
    if (await live.locator(".animate-spin").count() !== 1) {
      throw new Error("实时未完成子任务没有保持运行中 spinner");
    }

    const completed = page.locator("#completed-interrupted-tool");
    await completed.getByText("完成", { exact: true }).waitFor({ state: "visible", timeout: 3000 });
    if (await completed.getByText("已取消", { exact: true }).count() !== 0) {
      throw new Error("中断 turn 中已完成的子任务被误标为取消");
    }
  });

  await check("T14 消息反馈弹窗关闭后把焦点还给原消息动作", async () => {
    const trigger = page.getByRole("button", { name: "打开消息反馈" });
    await trigger.click();
    const dialog = page.getByRole("dialog", { name: "反馈这条回复" });
    await dialog.waitFor({ state: "visible", timeout: 3000 });
    if (!(await page.getByLabel("附上以上回复摘录，帮助定位问题").isChecked())) {
      throw new Error("当前回复摘录未以用户可见勾选态呈现");
    }
    await dialog.getByRole("button", { name: "关闭" }).click();
    await dialog.waitFor({ state: "hidden", timeout: 3000 });
    const handle = await trigger.elementHandle();
    if (!handle) throw new Error("关闭后找不到原消息动作按钮");
    await page.waitForFunction(
      (el) => el instanceof HTMLElement && document.activeElement === el,
      handle,
      { timeout: 3000 },
    );
  });

  await check("T15 活动 turn 中专用 Ask UI 在移动端可点选并提交", async () => {
    // 移动视口是本用例的局部条件,必须还原:主 harness 页面被后续用例复用,
    // 遗留 390×844 会静默改变别人的布局/像素断言语义。
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await runAskQuestionMobileCase();
    } finally {
      if (DEFAULT_VIEWPORT) await page.setViewportSize(DEFAULT_VIEWPORT).catch(() => {});
    }
  });

  async function runAskQuestionMobileCase() {
    await page.evaluate(() => window.__mountAskQuestion());
    const dialog = page.getByRole("dialog", { name: "用户问答" });
    await dialog.waitFor({ state: "visible", timeout: 3000 });
    await dialog.getByRole("radio", { name: /仿古画卷2\.5D/ }).click();
    await dialog.getByRole("button", { name: "提交" }).click();
    await dialog.waitFor({ state: "hidden", timeout: 3000 });
    const responses = await page.evaluate(() => window.__askQuestion.responses);
    if (responses.length !== 1) {
      throw new Error(`Ask UI 回调次数=${responses.length},应为 1`);
    }
    const response = responses[0];
    const expected = {
      requestId: "ask-active-r1",
      behavior: "allow",
      updatedInput: {
        questions: [
          {
            header: "画面风格",
            question: "画面风格选哪种?",
            multiSelect: false,
            options: [
              { label: "仿古画卷2.5D", description: "推荐，接近原画美感" },
              { label: "全3D低多边形", description: "偏现代游戏风格" },
            ],
          },
        ],
        answers: { "画面风格选哪种?": "仿古画卷2.5D" },
      },
    };
    if (JSON.stringify(response) !== JSON.stringify(expected)) {
      throw new Error(`Ask UI 回传漂移:${JSON.stringify(response)}`);
    }
  }

  await check("T18 点助手“引用”→预览可取消→再次引用后随正文发送", async () => {
    const root = page.locator("#message-quote-root");
    // OCV5-359:「引用」在助手动作条的「更多操作」菜单里(Portal,按页面级 menuitem 定位)。
    const more = root.getByTestId("assistant-actions").getByRole("button", { name: "更多操作" });
    const quote = {
      click: async () => {
        await more.click();
        await page.getByRole("menu").getByRole("menuitem", { name: "引用" }).click();
        await page.getByRole("menu").waitFor({ state: "hidden", timeout: 3000 });
      },
    };
    await quote.click();
    await root.getByText("正在引用 从简").waitFor({ state: "visible", timeout: 3000 });
    await root.getByText("这是需要被引用的完整回答").last().waitFor({ state: "visible", timeout: 3000 });
    await root.getByRole("button", { name: "取消引用" }).click();
    if (await root.getByText("正在引用 从简").count()) {
      throw new Error("取消后引用预览仍存在");
    }
    await quote.click();
    const composer = root.getByPlaceholder("给从简发消息…");
    await composer.fill("请重点解释这一段");
    await root.getByRole("button", { name: "发送" }).click();
    const sends = await page.evaluate(() => window.__messageQuote.sends);
    const expected = [{
      text: "请重点解释这一段",
      replyTo: {
        messageId: "assistant-quote-probe",
        role: "assistant",
        text: "这是需要被引用的完整回答",
      },
    }];
    if (JSON.stringify(sends) !== JSON.stringify(expected)) {
      throw new Error(`引用发送参数不完整:${JSON.stringify(sends)}`);
    }
  });

  await check("T19 真 IndexedDB 多标签陈旧快照不抹除/复活发送日志", async () => {
    const result = await page.evaluate(() => window.__runPendingDispatchJournalProbe());
    if (!result.survivedStaleWrite) {
      throw new Error("陈旧 whole-session 写入抹除了 exact pending-dispatch journal");
    }
    if (!result.resistedResurrection) {
      throw new Error("已 ACK 删除的 exact pending-dispatch 被陈旧快照复活");
    }
  });

  // ── T21 真 WS 帧 replay ────────────────────────────────────────────────────────
  // 断言的是**用户可见事实**:一轮真实帧进来,时间线上该出现几条、什么顺序、工具卡里
  // 是不是那条真命令与真输出、思考卡是不是实时展开而终态自动折叠、终态有没有清掉发送态。
  // 中间任何一层(帧解析 / reducer 归并键 / 虚拟条目键 / 卡片分派)漂了都会红。

  await check("T21 真 WS 帧驱动真时间线:条目顺序、工具卡内容、思考折叠、终态清发送", async () => {
    const cmid = await page.evaluate(() => window.__replayDrive.openTurn());
    if (typeof cmid !== "string" || !cmid.startsWith("m-")) {
      throw new Error(`真实发送未铸出 clientMessageId: ${JSON.stringify(cmid)}`);
    }
    // 乐观 user 行先落地,且 socket 认为该会话正在等响应。
    await waitForReplay(
      (s) => s.rows.length === 1 && s.rows[0].role === "user" && s.sending,
      "真实发送后没有出现唯一一条 user 行 + 发送态",
    );
    await replayRoot.getByText(replayMarkers.userText).waitFor({ state: "visible", timeout: 3000 });

    // ① thinking 帧:实时思考正文可见(live 展开),这是 #158 折叠回归的正向对照。
    await page.evaluate(() => window.__replayDrive.pushNextFrame());
    await replayRoot.getByText(replayMarkers.thinking).waitFor({ state: "visible", timeout: 3000 });

    // ② 其余帧(tool_use → tool_output_tail → tool_result → 正文两段 delta → isFinal)。
    const pushed = await page.evaluate(() => window.__replayDrive.pushRemainingFrames());
    const total = await page.evaluate(() => window.__replayDrive.frameCount());
    if (pushed !== total) throw new Error(`帧未全部推入: ${pushed}/${total}`);

    // 终态:发送态清掉(isFinal 被消化),时间线恰好四条真实记录且顺序正确。
    const settled = await waitForReplay(
      (s) => !s.sending && s.rows.length === 4,
      "终帧到达后没有收敛为 4 条时间线记录 + 非发送态",
    );
    const roles = settled.rows.map((r) => r.role);
    if (JSON.stringify(roles) !== JSON.stringify(EXPECTED_TIMELINE_ROLES)) {
      throw new Error(`时间线条目顺序漂移: ${JSON.stringify(roles)}`);
    }
    // 虚拟列表实际挂载的条目键必须与逻辑行一一对应(条目键漂移=虚拟列表重复/丢行)。
    if (settled.keys.length !== settled.rows.length) {
      throw new Error(
        `虚拟条目数(${settled.keys.length})与逻辑行数(${settled.rows.length})不一致: ${JSON.stringify(settled.keys)}`,
      );
    }

    // 工具卡:头部直出 wire 携带的真命令;展开后是 wire 携带的真输出(不是 stub 替身)。
    await replayRoot.getByText(replayMarkers.toolCommand).first().waitFor({ state: "visible", timeout: 3000 });
    const toolRowKey = settled.rows.find((r) => r.role === "tool")?.id;
    if (!toolRowKey) throw new Error("时间线里没有 tool 行");
    const toolCard = replayRoot
      .locator("[data-chat-virtual-key]")
      .filter({ hasText: replayMarkers.toolCommand })
      .first();
    await toolCard.locator("button").first().click();
    await toolCard.getByText(replayMarkers.toolOutput).waitFor({ state: "visible", timeout: 3000 });

    // assistant 终态正文:两段 delta 必须拼成同一条回答(而不是裂成两行)。
    await replayRoot.getByText(replayMarkers.answerHead).waitFor({ state: "visible", timeout: 3000 });
    await replayRoot.getByText(replayMarkers.answerTail).waitFor({ state: "visible", timeout: 3000 });
    const assistantRows = settled.rows.filter((r) => r.role === "assistant");
    if (assistantRows.length !== 1) {
      throw new Error(`两段 text delta 没有合并成单条 assistant 行: ${assistantRows.length} 条`);
    }

    // 思考卡:终态自动折叠(正文隐藏),受信点击后完整正文恢复。
    const thinkingBody = replayRoot.getByText(replayMarkers.thinking);
    await thinkingBody.waitFor({ state: "hidden", timeout: 3000 });
    const thinkingHeader = replayRoot.getByRole("button", { name: /思考|已思考/ }).first();
    await thinkingHeader.waitFor({ state: "visible", timeout: 3000 });
    await thinkingHeader.click();
    await thinkingBody.waitFor({ state: "visible", timeout: 3000 });
  });

  // ── T22 Enter / Shift+Enter / 中文 IME ────────────────────────────────────────
  // jsdom 里合成 KeyboardEvent 不带组合态(isComposing 物理恒 false),所以
  // `!e.nativeEvent.isComposing` 这道守卫在单测里等于不存在:删掉它单测照绿,而线上
  // 中文用户选词按回车就会误发半截草稿。这里用 CDP Input.imeSetComposition 造真实组合态。
  await check("T22 Enter 发送 / Shift+Enter 换行 / IME 组合中回车不误发", async () => {
    const composer = primaryComposer.getByPlaceholder("给从简发消息…");
    await composer.waitFor({ state: "visible", timeout: 3000 });
    const sendCount = async () => (await page.evaluate(() => window.__sends)).length;
    const value = () => composer.inputValue();
    const before = await sendCount();

    // ① Shift+Enter = 换行,绝不发送。
    await composer.click();
    await composer.fill("");
    await page.keyboard.type("第一段");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("第二段");
    if (await sendCount() !== before) throw new Error("Shift+Enter 误发了消息");
    if (await value() !== "第一段\n第二段") {
      throw new Error(`Shift+Enter 没有插入换行: ${JSON.stringify(await value())}`);
    }

    // ② 中文 IME 组合中:回车是"确认候选词",绝不能发送。
    const cdp = await page.context().newCDPSession(page);
    try {
      await composer.fill("");
      await cdp.send("Input.imeSetComposition", {
        text: "zhongwen",
        selectionStart: 8,
        selectionEnd: 8,
      });
      const composingValue = await value();
      if (!composingValue.includes("zhongwen")) {
        throw new Error(`未进入真实 IME 组合态: ${JSON.stringify(composingValue)}`);
      }
      await page.keyboard.press("Enter");
      if (await sendCount() !== before) {
        throw new Error("IME 组合过程中按回车把半截草稿发出去了(isComposing 守卫失效)");
      }
      // 组合结束(选词落定)→ 提交组合文本,退出组合态。
      await cdp.send("Input.insertText", { text: "中文候选" });
      await cdp.send("Input.imeSetComposition", { text: "", selectionStart: -1, selectionEnd: -1 });
    } finally {
      await cdp.detach().catch(() => {});
    }

    // ③ 组合结束后 Enter 正常发送,且载荷文本精确。
    await composer.fill("组合已结束可以发送");
    await page.keyboard.press("Enter");
    const sends = await page.evaluate(() => window.__sends);
    if (sends.length !== before + 1) {
      throw new Error(`组合结束后的 Enter 未发送(或多发): ${sends.length - before} 次`);
    }
    if (sends[sends.length - 1].text !== "组合已结束可以发送") {
      throw new Error(`发送载荷文本不精确: ${JSON.stringify(sends[sends.length - 1])}`);
    }
    if (await value() !== "") throw new Error("发送后草稿未清空");
  });

  // ── T23 会话内切模型 ─────────────────────────────────────────────────────────
  // 用户可见事实:点顶栏模型名 → 菜单弹出 → 点另一个模型 → 真的切过去(菜单关闭、
  // 顶栏显示新模型、上层收到精确 model id);标了「暂不可用」的模型点不动、也不会被
  // 静默切过去。前半段守的是 2026-07-18 附件事故那一类(Radix 菜单项受信点击的
  // post-dispatch 副作用被同步卸载杀死),jsdom 的 fireEvent 走不出这条真实序列。
  await check("T23 顶栏切模型:受信点选生效并回显,降级模型点不动", async () => {
    const fixture = await page.evaluate(() => window.__modelFixture);
    const { markers, ids } = fixture;
    const modelRoot = page.locator("#model-selector-root");
    const trigger = modelRoot.getByRole("button", { name: "选择对话模型" });
    await trigger.waitFor({ state: "visible", timeout: 3000 });
    if (!(await trigger.textContent())?.includes(markers.current)) {
      throw new Error(`触发器未显示当前模型: ${JSON.stringify(await trigger.textContent())}`);
    }

    // ① 受信点击展开:三个候选都在,降级项带「暂不可用」徽记(用户看得见为什么不能选)。
    await trigger.click();
    const targetItem = page.getByRole("menuitem", { name: new RegExp(markers.target) });
    const degradedItem = page.getByRole("menuitem", { name: new RegExp(markers.degraded) });
    await targetItem.waitFor({ state: "visible", timeout: 3000 });
    await degradedItem.waitFor({ state: "visible", timeout: 3000 });
    if (!(await degradedItem.textContent())?.includes("暂不可用")) {
      throw new Error("降级模型没有「暂不可用」徽记(用户无从判断为何选不了)");
    }

    // ② 点另一个模型:上层收到精确 id、菜单关闭、触发器回显新模型。
    //    这三件事都是 select 之后才发生的副作用 —— 菜单项在派发中被卸载就会全丢。
    await targetItem.click();
    await targetItem.waitFor({ state: "hidden", timeout: 3000 });
    const picks = await page.evaluate(() => window.__modelPicks);
    if (JSON.stringify(picks) !== JSON.stringify([ids.target])) {
      throw new Error(`onSelect 收到的 model id 不精确: ${JSON.stringify(picks)}`);
    }
    const afterLabel = await trigger.textContent();
    if (!afterLabel?.includes(markers.target)) {
      throw new Error(`切换后触发器仍未回显新模型: ${JSON.stringify(afterLabel)}`);
    }

    // ③ 降级模型:真浏览器里点不动(生产 CSS data-[disabled]:pointer-events-none),
    //    受信点击落在菜单容器上 → 不切模型、也不误关菜单。
    await trigger.click();
    await degradedItem.waitFor({ state: "visible", timeout: 3000 });
    const degradedState = await degradedItem.evaluate((el) => ({
      ariaDisabled: el.getAttribute("aria-disabled"),
      pointerEvents: getComputedStyle(el).pointerEvents,
    }));
    if (degradedState.ariaDisabled !== "true") {
      throw new Error("降级模型未对读屏/键盘用户暴露 aria-disabled");
    }
    if (degradedState.pointerEvents !== "none") {
      throw new Error(`降级模型仍可接收指针事件: pointer-events=${degradedState.pointerEvents}`);
    }
    const box = await degradedItem.boundingBox();
    if (!box) throw new Error("降级模型不可见");
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    const picksAfter = await page.evaluate(() => window.__modelPicks);
    if (picksAfter.length !== picks.length) {
      throw new Error(`点降级模型把会话切过去了: ${JSON.stringify(picksAfter)}`);
    }
    await degradedItem.waitFor({ state: "visible", timeout: 1000 });
    await page.keyboard.press("Escape");
    await degradedItem.waitFor({ state: "hidden", timeout: 3000 });
    if (!(await trigger.textContent())?.includes(markers.target)) {
      throw new Error("降级项交互后触发器显示的模型被改掉了");
    }
  });

  // ── T24 markdown 富块:mermaid ────────────────────────────────────────────────
  // 助手回复几乎全部经 markdown,而 ```mermaid 是 MarkdownImpl 里一条完全独立的分支
  // (dynamic import → parse → render → dangerouslySetInnerHTML),此前零测试。
  // jsdom 没有 SVG 布局,画不出也量不了 —— 只有真浏览器能证明"图真的出来了"。
  await check("T24 mermaid 有效语法真出 SVG、半截语法回退可读源码不白屏", async () => {
    const ok = page.getByTestId("mermaid-ok");
    const broken = page.getByTestId("mermaid-broken");

    // ① 有效图:等到真 <svg> 落地(动态 import mermaid + render 是异步的,轮询等落定)。
    // RichBlockToolbar 自带 3 个 Lucide 图标 <svg>,限定在 [data-testid="mermaid-diagram"] 内取真流程图 SVG。
    const svg = ok.getByTestId("mermaid-diagram").locator("svg");
    await svg.waitFor({ state: "attached", timeout: 20000 });
    const okState = await ok.evaluate((el) => {
      const node = el.querySelector('[data-testid="mermaid-diagram"] svg');
      const rect = node?.getBoundingClientRect();
      return {
        text: (el.textContent ?? "").trim(),
        width: rect?.width ?? 0,
        height: rect?.height ?? 0,
        svgText: node?.textContent ?? "",
      };
    });
    if (okState.text.includes("图表渲染中")) throw new Error("有效 mermaid 仍卡在渲染中占位");
    if (okState.width < 10 || okState.height < 10) {
      throw new Error(`mermaid SVG 没有真实尺寸: ${okState.width}×${okState.height}(用户看到的是空白框)`);
    }
    // 出的是这张图,不是随便一个 <svg>(节点文案来自源码)。
    if (!okState.svgText.includes("MERMAIDOKSTART") || !okState.svgText.includes("MERMAIDOKEND")) {
      throw new Error(`mermaid 出的图不含源码里的节点: ${JSON.stringify(okState.svgText.slice(0, 120))}`);
    }

    // ② 半截/无效语法:回退成可读源码,不留占位、不白屏。
    await broken.locator("pre").waitFor({ state: "visible", timeout: 20000 });
    const brokenState = await broken.evaluate((el) => ({
      text: (el.textContent ?? "").trim(),
      pre: el.querySelector("pre")?.textContent ?? "",
      svgs: el.querySelectorAll("svg").length,
    }));
    if (brokenState.text.includes("图表渲染中")) throw new Error("无效 mermaid 永远停在渲染中占位");
    if (!brokenState.pre.includes("MERMAIDBROKENSOURCE")) {
      throw new Error(`无效 mermaid 未回退出原始源码: ${JSON.stringify(brokenState.pre.slice(0, 120))}`);
    }
    if (brokenState.svgs !== 0) throw new Error("无效 mermaid 仍渲染了图(应只回退源码)");

    // ②·5 OCV5-976: 宽横向流程图点全屏放大预览时，SVG 必须按真实几何尺寸铺开（不得塌缩成 300px），
    //      且放大/缩小/适应窗口控制真实改变渲染尺寸，全屏副本 id 与行内隔离。
    const wide = page.getByTestId("mermaid-wide");
    await wide.getByTestId("mermaid-diagram").locator("svg").waitFor({ state: "attached", timeout: 20000 });
    const inlineWideId = await wide.getByTestId("mermaid-diagram").locator("svg").getAttribute("id");
    await wide.getByRole("button", { name: "全屏放大预览" }).click();
    const fsDialog = page.getByRole("dialog", { name: "流程图预览" });
    await fsDialog.waitFor({ state: "visible", timeout: 5000 });
    const fsMetrics = await fsDialog.evaluate((el) => {
      const vp = el.querySelector('[data-testid="mermaid-fullscreen-viewport"]');
      const svgEl = el.querySelector('[data-testid="mermaid-fullscreen-stage"] svg');
      const vpRect = vp?.getBoundingClientRect();
      const svgRect = svgEl?.getBoundingClientRect();
      return {
        vpWidth: vpRect?.width ?? 0,
        svgWidth: svgRect?.width ?? 0,
        svgHeight: svgRect?.height ?? 0,
        svgId: svgEl?.getAttribute("id") ?? "",
      };
    });
    if (fsMetrics.svgId === inlineWideId) {
      throw new Error(`全屏流程图与行内 SVG 共用 id=${fsMetrics.svgId}（会导致 marker/style 冲突）`);
    }
    if (fsMetrics.svgWidth < fsMetrics.vpWidth * 0.7 || fsMetrics.svgWidth < 600) {
      throw new Error(
        `宽流程图全屏预览塌缩过小: svgWidth=${fsMetrics.svgWidth.toFixed(1)}, vpWidth=${fsMetrics.vpWidth.toFixed(1)}`,
      );
    }
    // 点击「放大」真实增大 SVG 渲染宽度
    await fsDialog.getByRole("button", { name: "放大" }).click();
    const zoomedWidth = await fsDialog.evaluate(() => {
      const svgEl = document.querySelector('[data-testid="mermaid-fullscreen-stage"] svg');
      return svgEl?.getBoundingClientRect().width ?? 0;
    });
    if (zoomedWidth <= fsMetrics.svgWidth + 20) {
      throw new Error(`点击放大后流程图未变大: before=${fsMetrics.svgWidth.toFixed(1)}, after=${zoomedWidth.toFixed(1)}`);
    }
    // 关闭弹窗以便后续 body 顶层残留检查
    await fsDialog.getByRole("button", { name: "关闭全屏预览" }).click();
    await fsDialog.waitFor({ state: "hidden", timeout: 5000 });

    // ③ 富块不许往 <body> 顶层塞节点。mermaid 对坏输入调 render 会把 "Syntax error"
    //    图挂到 body 上并残留(用户看到一个飘在页面上的红叉图),生产代码靠先 parse 挡住。
    //    这里不认 mermaid 的内部命名(实现细节,换版本就漂),只认"body 顶层多出了不属于
    //    harness 挂载点的东西"—— 实测:摘掉 parse 守卫,这里就多出一个 div#dmmdrj。
    const strays = await page.evaluate(() =>
      Array.from(document.body.children)
        .filter((el) => el.tagName !== "SCRIPT" && el.id !== "root" && !el.id.endsWith("-root"))
        .map((el) => `${el.tagName.toLowerCase()}#${el.id || "(no-id)"}`),
    );
    if (strays.length > 0) {
      throw new Error(`markdown 富块把节点注入了 <body> 顶层: ${JSON.stringify(strays)}`);
    }
  });
}
