import { waitForAnimationsSettled } from "../densityHelpers.mjs";

export async function runPreviewAndMobileScrollSuite(ctx) {
  const {
    check,
    browser,
    page,
    TOUCH_MIN,
    WHEEL_QUIET_MS,
    previewHtml,
    mobileHtml,
    watchRuntimeErrors,
    serveBuiltAsset,
    setScreenshotPage,
  } = ctx;

  let previewContext;
  let mobileContext;
  try {
  async function assertContainerPreviewFillsViewport(page, expectedDevice, width, height, top = 0) {
    const dialog = page.getByRole("dialog", { name: "容器网页预览与元素评论" });
    await dialog.waitFor({ state: "visible", timeout: 3000 });
    const active = dialog.getByRole("button", { name: `${expectedDevice}预览` });
    if ((await active.getAttribute("aria-pressed")) !== "true") {
      throw new Error(`访问端未自动选择${expectedDevice}预览`);
    }
    const viewport = dialog.getByTestId("container-preview-viewport");
    await waitForAnimationsSettled(viewport);
    const box = await viewport.boundingBox();
    if (!box) throw new Error("容器预览没有可测量画布");
    if (
      Math.abs(box.x) > 1 ||
      Math.abs(box.y - top) > 1 ||
      Math.abs(box.width - width) > 1 ||
      Math.abs(box.height - height) > 1
    ) {
      throw new Error(`容器预览未铺满:${JSON.stringify(box)}，期望 0,${top} ${width}×${height}`);
    }
    if ((await viewport.getAttribute("data-fullscreen")) !== "true") {
      throw new Error("匹配访问端的预览未进入 fullscreen 布局");
    }
    const overflow = await dialog.evaluate((node) => {
      const shell = node.querySelector(".preview-shell");
      return {
        dialog: node.scrollWidth > node.clientWidth,
        shell: shell instanceof HTMLElement && shell.scrollWidth > shell.clientWidth,
      };
    });
    if (overflow.dialog || overflow.shell) {
      throw new Error(`全屏预览自身产生横向溢出:${JSON.stringify(overflow)}`);
    }

    const reveal = dialog.getByRole("button", { name: "显示预览控制" });
    await reveal.waitFor({ state: "visible", timeout: 4500 });
    if (await dialog.getByRole("button", { name: "关闭网页预览" }).count()) {
      throw new Error("空闲后顶部控制栏仍在遮挡预览");
    }
    if (await dialog.getByRole("button", { name: "评论" }).count()) {
      throw new Error("空闲后底部工具栏仍在遮挡预览");
    }

    const revealBox = await reveal.boundingBox();
    if (
      !revealBox ||
      revealBox.width < TOUCH_MIN ||
      revealBox.height < TOUCH_MIN ||
      revealBox.x < 0 ||
      revealBox.y < top ||
      revealBox.x + revealBox.width > width + 1 ||
      revealBox.y + revealBox.height > top + height + 1
    ) {
      throw new Error(`控制唤醒按钮尺寸或安全区位置不合格:${JSON.stringify(revealBox)}`);
    }

    const previewFrame = dialog.frameLocator("iframe");
    await previewFrame.getByRole("button", { name: "预览页面测试按钮" }).click();
    if ((await previewFrame.locator("body").getAttribute("data-clicked")) !== "true") {
      throw new Error("收起控件后 iframe 页面没有收到真实点击");
    }
    if (await dialog.getByRole("button", { name: "关闭网页预览" }).count()) {
      throw new Error("点击预览页面意外展开了控制栏");
    }

    await reveal.click();
    const closeBox = await dialog.getByRole("button", { name: "关闭网页预览" }).boundingBox();
    if (!closeBox || closeBox.width < TOUCH_MIN || closeBox.height < TOUCH_MIN) {
      throw new Error(`恢复后的关闭控件触控尺寸不足:${JSON.stringify(closeBox)}`);
    }
    await dialog.getByRole("button", { name: `${expectedDevice}预览` }).waitFor({
      state: "visible",
      timeout: 1000,
    });
    await dialog.getByRole("button", { name: "评论" }).waitFor({
      state: "visible",
      timeout: 1000,
    });
  }

  // 预览用例过去用 page.setContent() 就地摧毁主 harness 页面(#root 与全部
  // timeline 根节点随之消失),之后任何依赖主 harness 的新用例都会静默失效 ——
  // 在空页面上做"缺席断言"更是恒真。改成独立 context/page,主 harness 保持完好。
  previewContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const previewPage = await previewContext.newPage();
  watchRuntimeErrors(previewPage, "preview");
  // 走同一个 http 源(而不是 setContent + about:blank),字体/遥测才能命中与主 harness
  // 相同的 stub 路由;否则相对 URL 在 about:blank 下直接抛错,又变成 console.error 噪声。
  const previewUrl = "http://127.0.0.1/__openclaude_browser_preview__";
  await previewPage.route("**/*", serveBuiltAsset);
  await previewPage.route(previewUrl, (route) => route.fulfill({
    status: 200,
    contentType: "text/html",
    body: previewHtml,
  }));
  await previewPage.goto(previewUrl);

  await check("T16 移动全屏预览空闲收起控件且不吞页面触控", async () => {
    setScreenshotPage(previewPage);
    await previewPage.setViewportSize({ width: 390, height: 844 });
    await previewPage.evaluate(() => {
      document.documentElement.style.setProperty("--oc-visual-offset-top", "24px");
      document.documentElement.style.setProperty("--oc-visual-height", "780px");
      window.__mountContainerPreview();
    });
    await assertContainerPreviewFillsViewport(previewPage, "移动", 390, 780, 24);
    await previewPage.evaluate(() => window.__unmountContainerPreview());
  });

  await check("T17 PC 全屏预览空闲收起控件且可按需恢复", async () => {
    setScreenshotPage(previewPage);
    await previewPage.setViewportSize({ width: 1440, height: 900 });
    await previewPage.evaluate(() => {
      document.documentElement.style.removeProperty("--oc-visual-offset-top");
      document.documentElement.style.removeProperty("--oc-visual-height");
      window.__mountContainerPreview();
    });
    await assertContainerPreviewFillsViewport(previewPage, "桌面", 1440, 900);
    await previewPage.evaluate(() => window.__unmountContainerPreview());
  });

  // ── T25 移动整页布局 ─────────────────────────────────────────────────────────
  // 已有的移动覆盖(T13 工具卡 375px / T15 Ask UI / T16 预览)都是单组件,整页的
  // 顶栏拥挤与正文横向溢出**没人看**。而聊天滚动区是 overflow-x-hidden:超出视口的
  // 内容不是"可以滑过去看",是**直接被裁掉、用户永远看不到**。
  mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const mobilePage = await mobileContext.newPage();
  watchRuntimeErrors(mobilePage, "mobile");
  const mobileUrl = "http://127.0.0.1/__openclaude_browser_mobile__";
  await mobilePage.route("**/*", serveBuiltAsset);
  await mobilePage.route(mobileUrl, (route) => route.fulfill({
    status: 200,
    contentType: "text/html",
    body: mobileHtml,
  }));
  await mobilePage.goto(mobileUrl);

  await check("T25 390×844 整页:顶栏入口不被挤出、宽正文不被裁、发送区可用", async () => {
    setScreenshotPage(mobilePage);
    const scroll = mobilePage.getByTestId("mobile-chat-scroll");
    await scroll.waitFor({ state: "visible", timeout: 5000 });
    // 正文渲染完(markdown 懒块 + 工具卡)再量几何:轮询只改"什么时候读",不放宽"读到什么"。
    await mobilePage.getByText("MOBILE_ASSISTANT_TAIL_MARKER").waitFor({ state: "visible", timeout: 10000 });

    // ① 整页不产生横向滚动(线上 body/#root 都是 overflow:hidden,这里量的是布局本身)。
    const pageWidth = await mobilePage.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    if (pageWidth.scrollWidth > pageWidth.clientWidth + 1) {
      throw new Error(`整页横向溢出: scrollWidth=${pageWidth.scrollWidth} > clientWidth=${pageWidth.clientWidth}`);
    }

    // ② 聊天区里超出视口的内容必须落在自己的横向滚动区内(那是"能滑着看完"),
    //    否则就是被 overflow-x-hidden 裁掉的不可达内容。
    const clipped = await mobilePage.evaluate(() => {
      const vw = document.documentElement.clientWidth;
      const scroller = document.querySelector('[data-testid="mobile-chat-scroll"]');
      if (!scroller) return { error: "找不到聊天滚动区" };
      const scrollable = (el) => {
        const ox = getComputedStyle(el).overflowX;
        return ox === "auto" || ox === "scroll";
      };
      const offenders = [];
      for (const el of scroller.querySelectorAll("*")) {
        const r = el.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) continue;
        if (r.left >= -1 && r.right <= vw + 1) continue;
        // 自己或某层祖先是显式横向滚动区,且该滚动区本身在视口内 → 用户滑得到,放行。
        let host = el;
        let reachable = false;
        while (host && host !== scroller) {
          if (scrollable(host)) {
            const hr = host.getBoundingClientRect();
            if (hr.left >= -1 && hr.right <= vw + 1) {
              reachable = true;
              break;
            }
          }
          host = host.parentElement;
        }
        if (reachable) continue;
        offenders.push({
          tag: el.tagName.toLowerCase(),
          cls: String(el.className).slice(0, 80),
          left: Math.round(r.left),
          right: Math.round(r.right),
          text: (el.textContent ?? "").trim().slice(0, 60),
        });
      }
      return { vw, count: offenders.length, sample: offenders.slice(0, 4) };
    });
    if (clipped.error) throw new Error(clipped.error);
    if (clipped.count > 0) {
      throw new Error(
        `聊天区有 ${clipped.count} 处内容溢出视口且不在横向滚动区内(移动端被裁掉看不见): ${JSON.stringify(clipped.sample)}`,
      );
    }

    // ③ 顶栏与输入坞底栏入口全在 390px 视口内（OCV5-843/844/862/872/1068：余额/站内信迁侧栏底，
    //    顶栏移除专家选择胶囊后扶正会话标题，会话内查找收敛在顶栏「更多操作」菜单，模型选择迁输入坞底栏）。
    const mobileHeader = mobilePage.locator('[data-product-entry-scope="chat-header"]');
    if ((await mobileHeader.getByTestId("chat-agent-chip").count()) !== 0) {
      throw new Error("移动端顶栏仍残留已移除的 chat-agent-chip (OCV5-1068)");
    }
    const headerEntries = [
      [mobileHeader.getByRole("button", { name: "打开菜单" }), "汉堡(唯一的移动侧栏入口)"],
      [mobileHeader.getByTestId("chat-session-title"), "顶栏会话标题"],
      [mobileHeader.getByTestId("header-overflow-trigger"), "顶栏更多操作(含会话内查找)"],
      [mobilePage.getByRole("button", { name: "选择对话模型" }), "底栏模型选择器"],
    ];
    for (const [locator, human] of headerEntries) {
      const box = await locator.boundingBox();
      if (!box) throw new Error(`顶栏/底栏「${human}」不可见`);
      if (box.x < 0 || box.x + box.width > 390 + 1) {
        throw new Error(`顶栏/底栏「${human}」被挤出视口: x=${Math.round(box.x)} w=${Math.round(box.width)}`);
      }
    }
    await mobileHeader.getByTestId("header-overflow-trigger").click();
    const findItem = mobilePage.getByRole("menuitem", { name: /会话内查找/ });
    await findItem.waitFor({ state: "visible", timeout: 3000 });
    await findItem.click();
    await findItem.waitFor({ state: "hidden", timeout: 3000 });
    if ((await mobilePage.evaluate(() => window.__mobilePage.findOpens)) !== 1) {
      throw new Error("移动端顶栏「更多操作」里的会话内查找点击未生效");
    }

    // ④ 三个关键入口真的按得动(受信点击 + 可观测结果),不是"渲染出来就算"。
    await mobilePage.getByRole("button", { name: "打开菜单" }).click();
    if ((await mobilePage.evaluate(() => window.__mobilePage.navOpens)) !== 1) {
      throw new Error("移动端汉堡点了没反应(侧栏抽屉打不开)");
    }
    const mobileAttach = mobilePage.locator('label[aria-label="添加附件"]');
    await mobileAttach.waitFor({ state: "visible", timeout: 3000 });
    const attachBox = await mobileAttach.boundingBox();
    if (!attachBox) throw new Error("移动端添加附件入口不可见");
    if (attachBox.x < 0 || attachBox.x + attachBox.width > 390 + 1) {
      throw new Error(`移动端添加附件被挤出视口: x=${Math.round(attachBox.x)} w=${Math.round(attachBox.width)}`);
    }
    // OCV5-992 / OCV5-998：「+」已升级为统一上下文与工作区增强菜单（内置技能/最近会话/资料库/网站构建模式），
    // 在移动端同样可用且不超出 390px 视口；同时严格不残留重复的「添加附件」「本地文件」菜单项（附件唯一入口是一级回形针）。
    const mobilePlus = mobilePage.getByRole("button", { name: "更多选项" });
    const plusBox = await mobilePlus.boundingBox();
    if (!plusBox) throw new Error("移动端「+」更多选项入口不可见");
    if (plusBox.x < 0 || plusBox.x + plusBox.width > 390 + 1) {
      throw new Error(`移动端「+」被挤出视口: x=${Math.round(plusBox.x)} w=${Math.round(plusBox.width)}`);
    }
    if ((await mobilePlus.getAttribute("title")) !== "更多选项") {
      throw new Error(`移动端「+」title 漂移: ${await mobilePlus.getAttribute("title")}`);
    }
    if (!(await mobilePlus.isEnabled())) {
      throw new Error("移动端「+」应可打开内置能力与资源菜单");
    }
    await mobilePlus.click();
    const plusMenu = mobilePage.getByTestId("composer-plus-menu-content");
    await plusMenu.waitFor({ state: "visible", timeout: 3000 });
    const plusMenuBox = await plusMenu.boundingBox();
    if (!plusMenuBox || plusMenuBox.x < -1 || plusMenuBox.x + plusMenuBox.width > 390 + 1) {
      throw new Error(`移动端「+」弹层超出 390px 视口: ${JSON.stringify(plusMenuBox)}`);
    }
    for (const tid of [
      "composer-menu-skills",
      "composer-menu-plugins",
      "composer-menu-recent-tasks",
      "composer-menu-library",
      "composer-menu-website-mode",
    ]) {
      if ((await plusMenu.getByTestId(tid).count()) !== 1) {
        throw new Error(`移动端「+」菜单缺少内置项 ${tid}`);
      }
    }
    if (
      (await plusMenu.getByRole("menuitem", { name: "添加附件" }).count()) !== 0 ||
      (await plusMenu.getByTestId("composer-menu-local-files").count()) !== 0 ||
      (await plusMenu.getByText("本地文件", { exact: true }).count()) !== 0
    ) {
      throw new Error("移动端「+」菜单仍残留重复的附件/本地文件项");
    }
    await mobilePage.keyboard.press("Escape");
    await plusMenu.waitFor({ state: "hidden", timeout: 3000 });

    const box = await mobilePage.getByRole("textbox").boundingBox();
    if (!box) throw new Error("输入框不可见");
    await mobilePage.getByRole("textbox").fill("MOBILE_SEND_MARKER");
    const send = mobilePage.getByRole("button", { name: "发送" });
    const sendBox = await send.boundingBox();
    if (!sendBox) throw new Error("发送按钮不可见");
    if (sendBox.x + sendBox.width > 390 + 1) {
      throw new Error(`发送按钮被挤出视口: right=${Math.round(sendBox.x + sendBox.width)}`);
    }
    await send.click();
    const sends = await mobilePage.evaluate(() => window.__mobilePage.sends);
    if (JSON.stringify(sends) !== JSON.stringify([{ text: "MOBILE_SEND_MARKER", mediaCount: 0 }])) {
      throw new Error(`移动端发送结果漂移: ${JSON.stringify(sends)}`);
    }
  });

  // ── T68 触屏动作行折叠(messages 审计 M-03)──────────────────────────────────────
  // 触屏没有 hover:此前每条消息下方常显整排 44px 动作图标(助手 5 个、用户 3 个)+ 状态标签,
  // 长会话里 1 行正文配 3 行 chrome。OCV5-295:助手复制常显，其余动作默认收进「更多操作」。
  // OCV5-359:助手「更多操作」是真下拉菜单(Radix Portal,role=menu/menuitem),不再是行内展开开关。
  // jsdom 无 CSS 量不出"看得见/看不见",这里在 (hover:none) 真生效的 390×844 上下文里量。
  await check("T68 390px 触屏:助手一击复制原文，更多菜单默认关闭且纯文本复制完整，用户动作可展开", async () => {
    setScreenshotPage(mobilePage);
    const hoverNone = await mobilePage.evaluate(() => matchMedia("(hover: none)").matches);
    if (!hoverNone) throw new Error("移动上下文未仿真 (hover: none),本用例前提不成立(hasTouch 丢了?)");

    // ① 历史用户行:默认折叠 —— 开关可见且 ≥44px,整排动作(复制)不可见(display:none,不只是透明)。
    const userRow = mobilePage.getByTestId("user-row").first();
    const userToggle = userRow.getByRole("button", { name: "更多操作" });
    await userToggle.waitFor({ state: "visible", timeout: 5000 });
    const toggleBox = await userToggle.boundingBox();
    if (!toggleBox || toggleBox.height < TOUCH_MIN || toggleBox.width < TOUCH_MIN) {
      throw new Error(`「更多操作」开关触控靶不足 44px: ${JSON.stringify(toggleBox)}`);
    }
    if ((await userToggle.getAttribute("aria-expanded")) !== "false") {
      throw new Error("历史用户行的动作行默认应折叠(aria-expanded=false)");
    }
    const userCopy = userRow.getByRole("button", { name: "复制", exact: true });
    if (await userCopy.isVisible()) {
      throw new Error("触屏下用户行的整排动作在未点开时就常显(M-03 回归)");
    }
    const rowActions = await userRow.evaluate((node) => {
      // 折叠态下整条动作区只该有开关这一排:量开关所在容器的高度。
      const toggle = node.querySelector('button[aria-label="更多操作"]');
      const container = toggle?.parentElement;
      return container ? container.getBoundingClientRect().height : -1;
    });
    if (rowActions < 0 || rowActions > 48) {
      throw new Error(`折叠态动作区应只有一排 44px 开关,实测高度 ${rowActions}px`);
    }

    // ② 受信点击开关 → 整排展开,每个动作 ≥44px;再点「收起操作」恢复折叠。
    await userToggle.click();
    await userCopy.waitFor({ state: "visible", timeout: 3000 });
    const copyBox = await userCopy.boundingBox();
    if (!copyBox || copyBox.height < TOUCH_MIN || copyBox.width < TOUCH_MIN) {
      throw new Error(`展开后动作按钮触控靶不足 44px: ${JSON.stringify(copyBox)}`);
    }
    const collapse = userRow.getByRole("button", { name: "收起操作" });
    if ((await collapse.getAttribute("aria-expanded")) !== "true") {
      throw new Error("点开后开关应报告 aria-expanded=true");
    }
    await collapse.click();
    await userCopy.waitFor({ state: "hidden", timeout: 3000 });
    if ((await userRow.getByRole("button", { name: "更多操作" }).getAttribute("aria-expanded")) !== "false") {
      throw new Error("收起后开关应回到 aria-expanded=false");
    }

    // ③ OCV5-295: every completed assistant has one-click copy, including the tail.
    // Clipboard is Chromium's real API; neither writeText nor the formatter is stubbed.
    await mobileContext.grantPermissions(["clipboard-read", "clipboard-write"], { origin: "http://127.0.0.1" });
    const wideAssistant = mobilePage.getByTestId("assistant-row").filter({ hasText: "MOBILE_ASSISTANT_TAIL_MARKER" });
    // 等到可见再判（OCV5-408）：上面刚收起用户行、授予剪贴板权限，CI 慢时这一行的动作区可能还在重渲染，
    // 瞬时 isVisible() 会偶发判为不可见。仍要求 3s 内可见，超时就是真回归，并带上该行按钮现状。
    const wideCopy = wideAssistant.getByRole("button", { name: "复制", exact: true }).last();
    try {
      await wideCopy.waitFor({ state: "visible", timeout: 3000 });
    } catch {
      const actions = await wideAssistant
        .evaluate((node) =>
          [...node.querySelectorAll("button")]
            .map((b) => `${b.getAttribute("aria-label") ?? b.textContent?.trim()}:${b.checkVisibility() ? "visible" : "hidden"}`)
            .join(", "),
        )
        .catch((e) => `row unavailable: ${e.message}`);
      throw new Error(`之前完成态宽内容助手行的一击复制入口消失(3s 内未出现;该行按钮:${actions})`);
    }
    const assistantRow = mobilePage.getByTestId("assistant-row").filter({ hasText: "MOBILE-ASSISTANT-COPY-FIXTURE" });
    const assistantCopy = assistantRow.getByRole("button", { name: "复制", exact: true });
    // 不用 getByRole:模态菜单打开时 Radix 给菜单外节点挂 aria-hidden,按 role 找不到触发按钮,
    // 而这里正要读它打开态的 aria-expanded。
    const assistantToggle = assistantRow.locator('button[aria-label="更多操作"]');
    // 菜单渲染在 Portal 里(不在 assistantRow 之下),按页面级 role=menu 定位。
    const assistantMenu = mobilePage.getByRole("menu");
    const plainCopy = assistantMenu.getByRole("menuitem", { name: "复制纯文本" });
    await assistantCopy.waitFor({ state: "visible", timeout: 5000 });
    for (const button of [assistantCopy, assistantToggle]) {
      const box = await button.boundingBox();
      if (!box || box.height < TOUCH_MIN || box.width < TOUCH_MIN) {
        throw new Error(`助手常显动作触控靶不足44px: ${JSON.stringify(box)}`);
      }
    }
    if ((await assistantToggle.getAttribute("aria-expanded")) !== "false" || await plainCopy.isVisible()) {
      throw new Error("末条助手更多菜单应默认关闭，复制纯文本不得常显");
    }
    const expectedCopy = await mobilePage.evaluate(() => window.__mobilePage.copyFixture);
    async function copyAndRead(button, expected, label) {
      // Reset to a sentinel so stale clipboard contents cannot make a broken click pass.
      await mobilePage.evaluate(() => navigator.clipboard.writeText("T68-NOT-COPIED"));
      await button.click();
      await mobilePage.waitForFunction(async (text) => await navigator.clipboard.readText() === text, expected, { timeout: 3000 });
      const actual = await mobilePage.evaluate(() => navigator.clipboard.readText());
      if (actual !== expected) throw new Error(`${label} 剪贴板全文不一致: ${JSON.stringify(actual)}`);
    }
    await copyAndRead(assistantCopy, expectedCopy.raw, "助手原文复制");
    await assistantToggle.click();
    await plainCopy.waitFor({ state: "visible", timeout: 3000 });
    await waitForAnimationsSettled(plainCopy);
    const plainBox = await plainCopy.boundingBox();
    if (!plainBox || plainBox.height < TOUCH_MIN || plainBox.width < TOUCH_MIN) {
      throw new Error(`纯文本复制触控靶不足44px: ${JSON.stringify(plainBox)}`);
    }
    if ((await assistantToggle.getAttribute("aria-expanded")) !== "true") {
      throw new Error("助手更多菜单打开后 aria-expanded 应为 true");
    }
    // 选中菜单项即执行并关闭菜单,焦点回到触发按钮。
    await copyAndRead(plainCopy, expectedCopy.plain, "助手纯文本复制");
    await assistantMenu.waitFor({ state: "hidden", timeout: 3000 });
    if ((await assistantToggle.getAttribute("aria-expanded")) !== "false") {
      throw new Error("助手菜单关闭后 aria-expanded 没有恢复 false");
    }
    // Esc 也能关:再开一次,按 Esc,菜单消失。
    await assistantToggle.click();
    await plainCopy.waitFor({ state: "visible", timeout: 3000 });
    await mobilePage.keyboard.press("Escape");
    await assistantMenu.waitFor({ state: "hidden", timeout: 3000 });
    if ((await assistantToggle.getAttribute("aria-expanded")) !== "false") {
      throw new Error("Esc 关闭助手菜单后 aria-expanded 没有恢复 false");
    }
    // T25 corroboration: wrapping must not hide or truncate the user's long token.
    const expectedUser = "MOBILE_LONG_TOKEN_MARKER_aG9yaXpvbnRhbC1vdmVyZmxvdy1yZWdyZXNzaW9uLWNhbmFyeS12ZXJ5LWxvbmctdW5icm9rZW4tdG9rZW4";
    if (await userRow.getByTestId("message-text").textContent() !== expectedUser) {
      throw new Error("用户长串正文被截断");
    }
    await userRow.getByRole("button", { name: "更多操作" }).click();
    await copyAndRead(userCopy, expectedUser, "用户长串复制");
    await userRow.getByRole("button", { name: "收起操作" }).click();
  });

  await check("T43 移动端首次上滑立即解除贴底，内容再长不回弹", async () => {
    setScreenshotPage(mobilePage);
    const scroll = mobilePage.getByTestId("mobile-chat-scroll");
    await mobilePage.evaluate(() => window.__mobilePage.growTimeline());
    await mobilePage.waitForFunction(() => {
      const node = document.querySelector('[data-testid="mobile-chat-scroll"]');
      // The old rows already overflow: wait for this growth's real Markdown,
      // not just its raw-text Suspense fallback, before sampling touch geometry.
      return node instanceof HTMLElement && node.scrollHeight > node.clientHeight + 200 &&
        Array.from(node.querySelectorAll('[data-chat-virtual-key="mobile-grow-0"] .prose p')).some(
          (paragraph) => paragraph.textContent === "MOBILE_GROW_0_35 触控滚动高度增长回归样本。",
        );
    }, null, { timeout: 5000 });
    // grow 后 layout 可能还在涨高；反复 armSticky 直到真贴底，避免 12px 级竞态。
    await mobilePage.waitForFunction(() => {
      window.__mobilePage.armSticky();
      const node = document.querySelector('[data-testid="mobile-chat-scroll"]');
      if (!(node instanceof HTMLElement)) return false;
      return Math.abs(node.scrollTop - (node.scrollHeight - node.clientHeight)) <= 2;
    }, null, { timeout: 5000 });
    const before = await scroll.evaluate((node) => ({
      top: node.scrollTop,
      height: node.scrollHeight,
      client: node.clientHeight,
    }));
    if (Math.abs(before.top - (before.height - before.client)) > 2) {
      throw new Error(`触控前未贴底: ${JSON.stringify(before)}`);
    }

    const box = await scroll.boundingBox();
    if (!box) throw new Error("移动聊天区无可触控几何");
    const cdp = await mobileContext.newCDPSession(mobilePage);
    const x = Math.round(box.x + box.width / 2);
    const y = Math.round(box.y + Math.min(180, box.height / 2));
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y, radiusX: 4, radiusY: 4, force: 1, id: 1 }],
    });
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x, y: y + 24, radiusX: 4, radiusY: 4, force: 1, id: 1 }],
    });
    await mobilePage.waitForTimeout(80);
    const duringGesture = await scroll.evaluate((node) => ({
      top: node.scrollTop,
      directManipulation: window.__mobilePage.directManipulation,
    }));
    if (!duringGesture.directManipulation) {
      throw new Error("触摸仍按住时 direct-manipulation 已被首个 scroll 事件错误释放");
    }
    await mobilePage.evaluate(() => window.__mobilePage.attemptViewportCorrection(120));
    const afterCorrection = await scroll.evaluate((node) => node.scrollTop);
    if (Math.abs(afterCorrection - duringGesture.top) > 2) {
      throw new Error(
        `触摸拖动期间 viewport correction 抢写 scrollTop: before=${duringGesture.top}, after=${afterCorrection}`,
      );
    }
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x, y: y + 56, radiusX: 4, radiusY: 4, force: 1, id: 1 }],
    });
    await mobilePage.waitForTimeout(80);
    const afterSecondMove = await scroll.evaluate((node) => node.scrollTop);
    if (afterSecondMove >= duringGesture.top - 2) {
      throw new Error(
        `触摸连续拖动未继续跟手: first=${duringGesture.top}, second=${afterSecondMove}`,
      );
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await cdp.detach();
    await mobilePage.waitForTimeout(80);

    const afterGesture = await scroll.evaluate((node) => ({
      top: node.scrollTop,
      following: window.__mobilePage.following,
      directManipulation: window.__mobilePage.directManipulation,
    }));
    if (afterGesture.top >= before.top - 2) {
      throw new Error(`触控上滑没有离开底部: before=${before.top}, after=${afterGesture.top}`);
    }
    if (afterGesture.following) {
      throw new Error("触控首次上滑后仍处于贴底态");
    }
    if (afterGesture.directManipulation) {
      throw new Error("触摸松手后 direct-manipulation 未释放");
    }

    await mobilePage.evaluate(() => window.__mobilePage.growTimeline());
    await mobilePage.waitForTimeout(300);
    const afterGrow = await scroll.evaluate((node) => ({
      top: node.scrollTop,
      following: window.__mobilePage.following,
    }));
    if (Math.abs(afterGrow.top - afterGesture.top) > 2) {
      throw new Error(
        `上滑后内容增长把视口拉走: gesture=${JSON.stringify(afterGesture)}, grow=${JSON.stringify(afterGrow)}`,
      );
    }
    if (afterGrow.following) throw new Error("内容增长后错误恢复贴底态");
  });
  await check("T63 滚轮连续上滑期间 controller 不写 scrollTop，无回弹，松开后也不补写", async () => {
    setScreenshotPage(mobilePage);
    const scroll = mobilePage.getByTestId("mobile-chat-scroll");
    await mobilePage.evaluate(() => window.__mobilePage.growTimeline());
    await mobilePage.waitForFunction(() => {
      const node = document.querySelector('[data-testid="mobile-chat-scroll"]');
      return node instanceof HTMLElement && node.scrollHeight > node.clientHeight + 1200;
    }, null, { timeout: 5000 });
    await mobilePage.evaluate(() => window.__mobilePage.armSticky());
    await mobilePage.waitForTimeout(WHEEL_QUIET_MS + 80);
    await mobilePage.evaluate(() => { window.__mobilePage.programmaticWrites = 0; });
    const box = await scroll.boundingBox();
    if (!box) throw new Error("移动聊天区无可滚轮几何");
    const x = Math.round(box.x + box.width / 2);
    const y = Math.round(box.y + box.height / 2);
    await mobilePage.mouse.move(x, y);
    const before = await scroll.evaluate((node) => node.scrollTop);
    // 连续发出 12 次真实滚轮上滑。校正与真实 scroll 事件同步，不能用 Node 的
    // wait40 + 多次跨进程调用推断手势还活跃（实际曾到 303ms，已合法 quiet）。
    // 每一步都记下 scrollTop:任何一步位置比上一步更靠下(回弹)即失败。
    const tops = [];
    await scroll.evaluate((node) => {
      const samples = [];
      const waiters = new Map();
      let pending = null;
      let closed = false;
      const onWheel = (event) => { pending = { trusted: event.isTrusted, at: performance.now() }; };
      const onScroll = () => {
        if (!pending) return;
        const input = pending;
        pending = null;
        // Installed after React's native scroll listener and attachWheelFence.
        // Observe the real scroll after its transient intent mark was consumed,
        // then attempt RO-style correction in this same browser microtask.
        queueMicrotask(() => {
          if (closed) return;
          const s = {
            top: node.scrollTop,
            fence: window.__mobilePage.wheelFence,
            writes: window.__mobilePage.programmaticWrites,
            trusted: input.trusted,
            inputToScrollMs: performance.now() - input.at,
          };
          window.__mobilePage.attemptViewportCorrection(24);
          s.writesAfterCorrection = window.__mobilePage.programmaticWrites;
          const index = samples.push(s) - 1;
          const waiter = waiters.get(index);
          if (waiter) {
            clearTimeout(waiter.timer);
            waiters.delete(index);
            waiter.resolve(s);
          }
        });
      };
      node.addEventListener("wheel", onWheel, { passive: true });
      node.addEventListener("scroll", onScroll, { passive: true });
      window.__t63Gesture = {
        samples,
        take(index) {
          if (samples[index]) return Promise.resolve(samples[index]);
          return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              waiters.delete(index);
              reject(new Error(`真实滚轮未产生 scroll 样本: step=${index + 1}, observed=${samples.length}`));
            }, 5000);
            waiters.set(index, { resolve, reject, timer });
          });
        },
        cleanup() {
          closed = true;
          node.removeEventListener("wheel", onWheel);
          node.removeEventListener("scroll", onScroll);
          for (const waiter of waiters.values()) {
            clearTimeout(waiter.timer);
            waiter.reject(new Error("滚轮探针已结束"));
          }
          window.__t63Gesture = undefined;
        },
      };
    });
    try {
      for (let i = 0; i < 12; i += 1) {
        const [s] = await Promise.all([
          mobilePage.evaluate((index) => window.__t63Gesture.take(index), i),
          mobilePage.mouse.wheel(0, -120),
        ]);
        if (!s.trusted) throw new Error(`滚轮不是浏览器受信输入: ${JSON.stringify(s)}`);
        if (!s.fence) throw new Error(`第 ${i + 1} 次滚轮后篱笆未保持: ${JSON.stringify(s)}`);
        if (s.writes !== 0) throw new Error(`滚轮期间出现程序化 scrollTop 写入: ${JSON.stringify(s)}`);
        if (s.writesAfterCorrection !== 0) throw new Error(`篱笆内校正写入了 scrollTop: ${JSON.stringify(s)}`);
        tops.push(s.top);
      }
      const samples = await mobilePage.evaluate(() => window.__t63Gesture.samples);
      if (samples.length !== 12) throw new Error(`真实滚轮样本数不符: ${samples.length}`);
      console.log(`[T63 real scroll samples] ${JSON.stringify(samples)}`);
    } finally {
      await mobilePage.evaluate(() => window.__t63Gesture?.cleanup());
    }
    for (let i = 1; i < tops.length; i += 1) {
      if (tops[i] > tops[i - 1] + 1) {
        throw new Error(`滚轮上滑途中回弹: step ${i} ${tops[i - 1]} → ${tops[i]} (all=${tops.join(",")})`);
      }
    }
    if (tops[tops.length - 1] >= before - 600) {
      throw new Error(`滚轮上滑未实际移动视口: before=${before}, after=${tops[tops.length - 1]}`);
    }
    const held = tops[tops.length - 1];
    // 手势停下:quiet window(且滚动已静止)释放篱笆。篱笆期间被拦下的 12 次校正
    // 全部丢弃 —— 用户已经带着位移滚过去了,事后再对齐旧锚点就是第二次可见跳动。
    await mobilePage.waitForTimeout(WHEEL_QUIET_MS + 200);
    const after = await scroll.evaluate((node) => ({
      top: node.scrollTop,
      fence: window.__mobilePage.wheelFence,
      following: window.__mobilePage.following,
      writes: window.__mobilePage.programmaticWrites,
    }));
    if (after.fence) throw new Error(`滚轮停止后篱笆未释放: ${JSON.stringify(after)}`);
    if (after.following) throw new Error("滚轮上滑后仍处于贴底态");
    if (Math.abs(after.top - held) > 2) {
      throw new Error(`篱笆释放后视口被补写移动: held=${held}, after=${JSON.stringify(after)}`);
    }
    if (after.writes !== 0) throw new Error(`篱笆释放后出现程序化写入: ${JSON.stringify(after)}`);
    // 篱笆已释放,校正恢复即时生效(controller 仍是唯一写手)。
    await mobilePage.evaluate(() => window.__mobilePage.attemptViewportCorrection(24));
    const corrected = await scroll.evaluate((node) => node.scrollTop);
    if (Math.abs(corrected - (after.top + 24)) > 2) {
      throw new Error(`篱笆释放后校正未即时生效: ${after.top} → ${corrected}`);
    }
    // 静止后再长内容,视口不得被拉走。
    await mobilePage.evaluate(() => window.__mobilePage.growTimeline());
    await mobilePage.waitForTimeout(300);
    const afterGrow = await scroll.evaluate((node) => node.scrollTop);
    if (Math.abs(afterGrow - corrected) > 2) {
      throw new Error(`离底静止后内容增长把视口拉走: ${corrected} → ${afterGrow}`);
    }
  });
  await check("T65 上滑与底部占位收起合并进同一 scroll 事件时不被当成 clamp，追加内容不回底", async () => {
    setScreenshotPage(mobilePage);
    const scroll = mobilePage.getByTestId("mobile-chat-scroll");
    await mobilePage.evaluate(() => window.__mobilePage.growTimeline());
    await mobilePage.waitForFunction(() => {
      const node = document.querySelector('[data-testid="mobile-chat-scroll"]');
      return node instanceof HTMLElement && node.scrollHeight > node.clientHeight + 1200;
    }, null, { timeout: 5000 });
    // 底部先有 120px 占位(任务 HUD / 断线横幅 / 委派进度条),再贴底。
    await mobilePage.evaluate(() => window.__mobilePage.setBottomInset(120));
    await mobilePage.waitForSelector('[data-testid="mobile-bottom-inset"]');
    await mobilePage.evaluate(() => window.__mobilePage.armSticky());
    await mobilePage.waitForTimeout(WHEEL_QUIET_MS + 80);
    const before = await scroll.evaluate((node) => ({
      top: node.scrollTop,
      max: node.scrollHeight - node.clientHeight,
      client: node.clientHeight,
      following: window.__mobilePage.following,
    }));
    if (Math.abs(before.top - before.max) > 2 || !before.following) {
      throw new Error(`占位在场时未贴底: ${JSON.stringify(before)}`);
    }
    // 用户上滑 40px,同一帧内占位收起(clientHeight +120 → max -120):浏览器把 scrollTop
    // 夹到新 max,scroll 事件里 scrollTop == max,与 scrollHeight 收缩 clamp 同形。
    await mobilePage.evaluate(() => window.__mobilePage.scrollUpWithCollapse(40));
    await mobilePage.waitForTimeout(120);
    const after = await scroll.evaluate((node) => ({
      top: node.scrollTop,
      max: node.scrollHeight - node.clientHeight,
      client: node.clientHeight,
      following: window.__mobilePage.following,
    }));
    if (after.client <= before.client + 100) {
      throw new Error(`占位未收起, clientHeight 未增大: ${JSON.stringify({ before, after })}`);
    }
    if (after.following) {
      throw new Error(`上滑被 clamp 巧合吞掉, following 仍为 true: ${JSON.stringify({ before, after })}`);
    }
    // 追加内容:following=false 时流式 pin 不得把视口写回底部。
    await mobilePage.evaluate(() => { window.__mobilePage.programmaticWrites = 0; });
    await mobilePage.evaluate(() => window.__mobilePage.growTimeline());
    await mobilePage.waitForTimeout(300);
    const afterGrow = await scroll.evaluate((node) => ({
      top: node.scrollTop,
      max: node.scrollHeight - node.clientHeight,
      following: window.__mobilePage.following,
    }));
    if (Math.abs(afterGrow.top - after.top) > 2) {
      throw new Error(`占位收起后追加内容把视口拉回底部: ${JSON.stringify({ after, afterGrow })}`);
    }
    if (afterGrow.following) throw new Error("追加内容后错误恢复贴底态");
  });
  await check("T66 回到底部按钮不参与滚动几何：滚轮回底时 following 只翻一次、无 clamp 回弹、按钮只切可见", async () => {
    setScreenshotPage(mobilePage);
    const scroll = mobilePage.getByTestId("mobile-chat-scroll");
    await mobilePage.evaluate(() => window.__mobilePage.growTimeline());
    await mobilePage.waitForFunction(() => {
      const node = document.querySelector('[data-testid="mobile-chat-scroll"]');
      return node instanceof HTMLElement && node.scrollHeight > node.clientHeight + 1200;
    }, null, { timeout: 5000 });
    await mobilePage.evaluate(() => window.__mobilePage.armSticky());
    await mobilePage.waitForTimeout(WHEEL_QUIET_MS + 80);
    // 贴底态:dock 常驻挂载(它是 RO root 的子节点),只是不可见;记下此时的 scrollHeight。
    const dock = mobilePage.getByTestId("scroll-to-bottom-dock");
    const dockCount = await dock.count();
    if (dockCount !== 1) throw new Error(`贴底时 dock 未常驻挂载: count=${dockCount}`);
    const atBottom = await scroll.evaluate((node) => ({
      top: node.scrollTop,
      height: node.scrollHeight,
      max: node.scrollHeight - node.clientHeight,
      following: window.__mobilePage.following,
      dockVisible: document.querySelector('[data-testid="scroll-to-bottom-dock"]')?.getAttribute("data-visible"),
      dockHeight: document.querySelector('[data-testid="scroll-to-bottom-dock"]')?.getBoundingClientRect().height,
    }));
    if (!atBottom.following || Math.abs(atBottom.top - atBottom.max) > 2) {
      throw new Error(`T66 前置未贴底: ${JSON.stringify(atBottom)}`);
    }
    if (atBottom.dockVisible !== "false") throw new Error(`贴底时按钮应不可见: ${JSON.stringify(atBottom)}`);
    if (atBottom.dockHeight !== 0) throw new Error(`dock 必须零高度: ${JSON.stringify(atBottom)}`);
    const box = await scroll.boundingBox();
    if (!box) throw new Error("移动聊天区无可滚轮几何");
    const x = Math.round(box.x + box.width / 2);
    const y = Math.round(box.y + box.height / 2);
    await mobilePage.mouse.move(x, y);
    // 上滑 4 tick 离底 → 按钮出现。scrollHeight 不得因按钮出现而变化。
    for (let i = 0; i < 4; i += 1) {
      await mobilePage.mouse.wheel(0, -120);
      await mobilePage.waitForTimeout(40);
    }
    await mobilePage.waitForFunction(
      () => document.querySelector('[data-testid="scroll-to-bottom-dock"]')?.getAttribute("data-visible") === "true",
      null,
      { timeout: 2000 },
    );
    const away = await scroll.evaluate((node) => ({
      top: node.scrollTop,
      height: node.scrollHeight,
      following: window.__mobilePage.following,
      fence: window.__mobilePage.wheelFence,
    }));
    if (away.following) throw new Error(`上滑后仍贴底: ${JSON.stringify(away)}`);
    if (away.height !== atBottom.height) {
      throw new Error(`按钮出现改变了 scrollHeight: ${atBottom.height} → ${away.height}`);
    }
    const btn = mobilePage.getByTestId("scroll-to-bottom");
    const btnBox = await btn.boundingBox();
    if (!btnBox || btnBox.width < 30) throw new Error(`离底后按钮不可见: ${JSON.stringify(btnBox)}`);
    if (btnBox.y + btnBox.height > box.y + box.height + 1) {
      throw new Error(`按钮溢出滚动区底边: btn=${JSON.stringify(btnBox)} scroll=${JSON.stringify(box)}`);
    }
    // 篱笆仍在(离上次输入 <200ms)时滚轮回底。旧实现:following 翻真 → 按钮卸载 →
    // scrollHeight -52 → clamp scroll 事件带 hadUserIntent → 判成离底 → following 再翻假
    // → 按钮再挂载 …… 用户看到的是每次回底都弹一下。现在 following 只允许翻一次。
    await mobilePage.evaluate(() => { window.__mobilePage.followingFlips = 0; window.__mobilePage.programmaticWrites = 0; });
    const tops = [];
    for (let i = 0; i < 8; i += 1) {
      await mobilePage.mouse.wheel(0, 120);
      await mobilePage.waitForTimeout(40);
      tops.push(await scroll.evaluate((node) => node.scrollTop));
    }
    await mobilePage.waitForTimeout(WHEEL_QUIET_MS + 200);
    const back = await scroll.evaluate((node) => ({
      top: node.scrollTop,
      height: node.scrollHeight,
      max: node.scrollHeight - node.clientHeight,
      following: window.__mobilePage.following,
      flips: window.__mobilePage.followingFlips,
      fence: window.__mobilePage.wheelFence,
      writes: window.__mobilePage.programmaticWrites,
      dockVisible: document.querySelector('[data-testid="scroll-to-bottom-dock"]')?.getAttribute("data-visible"),
      dockCount: document.querySelectorAll('[data-testid="scroll-to-bottom-dock"]').length,
    }));
    if (back.fence) throw new Error(`回底静止后篱笆未释放: ${JSON.stringify(back)}`);
    if (Math.abs(back.top - back.max) > 2) throw new Error(`滚轮回底未到底: ${JSON.stringify(back)}`);
    if (!back.following) throw new Error(`回底后未恢复贴底: ${JSON.stringify(back)}`);
    if (back.flips !== 1) {
      throw new Error(`回底过程 following 翻转 ${back.flips} 次(应恰好 1 次): tops=${tops.join(",")} ${JSON.stringify(back)}`);
    }
    if (back.height !== atBottom.height) {
      throw new Error(`回底后 scrollHeight 变化(按钮参与了几何): ${atBottom.height} → ${back.height}`);
    }
    for (let i = 1; i < tops.length; i += 1) {
      if (tops[i] < tops[i - 1] - 1) {
        throw new Error(`滚轮回底途中被向上夹回: step ${i} ${tops[i - 1]} → ${tops[i]} (all=${tops.join(",")})`);
      }
    }
    if (back.writes !== 0) throw new Error(`回底期间出现程序化写入: ${JSON.stringify(back)}`);
    if (back.dockCount !== 1 || back.dockVisible !== "false") {
      throw new Error(`回底后按钮应仍挂载但不可见: ${JSON.stringify(back)}`);
    }
    // 贴底后追加内容仍跟随(following 真的稳定为 true,不是巧合落底)。
    await mobilePage.evaluate(() => window.__mobilePage.growTimeline());
    await mobilePage.waitForTimeout(300);
    const afterGrow = await scroll.evaluate((node) => ({
      dist: node.scrollHeight - node.scrollTop - node.clientHeight,
      following: window.__mobilePage.following,
    }));
    if (!afterGrow.following || afterGrow.dist > 2) {
      throw new Error(`回底后追加内容未跟随: ${JSON.stringify(afterGrow)}`);
    }
  });
  } finally {
    setScreenshotPage(page);
    if (previewContext) await previewContext.close();
    if (mobileContext) await mobileContext.close();
  }
}
