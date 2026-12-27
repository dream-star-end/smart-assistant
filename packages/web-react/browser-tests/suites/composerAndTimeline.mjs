import { writeFileSync } from "node:fs";
import { join } from "node:path";

export async function runComposerAndTimelineSuite(ctx) {
  const {
    CASE_TITLES,
    check,
    page,
    outDir,
    primaryComposer,
    plusButton,
    attachLabel,
    pinPageScroll,
    getAutoDreamReportRequests,
  } = ctx;

  await check(CASE_TITLES.T34, async () => {
    const memoryRoot = page.locator("#memory-report-root");
    await memoryRoot.getByText("还没有长期记忆", { exact: true }).waitFor({
      state: "visible",
      timeout: 8000,
    });
    const pill = memoryRoot.getByTestId("memory-automation-pill");
    await pill.waitFor({ state: "visible", timeout: 3000 });
    for (const name of ["book", "heart", "notes", "folder"]) {
      const image = memoryRoot.locator(`img[src="/memory-garden/${name}.webp"]`);
      await image.evaluate((el) => el.decode());
      const fitsCard = await image.evaluate((el) =>
        el.naturalWidth > 0 && el.naturalHeight > 0 && el.clientWidth > 0 &&
        el.clientWidth < el.parentElement.clientWidth,
      );
      if (!fitsCard) {
        throw new Error(`记忆插图未正确加载或未按卡片尺寸排版: ${name}`);
      }
    }
    const modal = page.getByTestId("memory-automation-modal");
    try {
      if ((await pill.innerText()).trim() !== "记忆设置" || await memoryRoot.getByRole("switch").count() !== 0) {
        throw new Error("记忆首页应显示设置入口而非开关");
      }
      await pill.click();
      await modal.waitFor({ state: "visible", timeout: 5000 });
      await modal.getByRole("tab", { name: "最近变化" }).click();
      await modal.getByText("暂无学习记录", { exact: true }).waitFor({ state: "visible", timeout: 5000 });
      for (let i = 0; i < 40 && getAutoDreamReportRequests() === 0; i += 1) {
        await page.waitForTimeout(50);
      }
      if (getAutoDreamReportRequests() < 1) {
        throw new Error("打开自动学习弹窗后未请求 /api/agents/main/auto-dream-report");
      }
      // 给 React 一个微任务+渲染周期消化 auto-dream-report 响应，再断言失败回执被彻底隐藏。
      await page.waitForTimeout(100);
      if (await modal.getByRole("region", { name: "最近一次学习" }).count() !== 0 ||
          await modal.getByRole("region", { name: "最近自动学习回执" }).count() !== 0 ||
          await modal.getByRole("region", { name: "Auto-Dream 梦境报告" }).count() !== 0 ||
          await modal.getByText("最近一次自动学习回执", { exact: true }).count() !== 0) {
        throw new Error("全面优化模式仍展示旧版梦境/自动学习报告卡");
      }
      if (await modal.getByText(/本次整理未完成/).count() !== 0 ||
          await memoryRoot.getByText(/本次整理未完成/).count() !== 0) {
        throw new Error("全面优化模式仍展示永远不会更新的旧版失败回执");
      }
      await modal.getByRole("tab", { name: "回收站" }).click();
      await modal.getByText("记忆回收站为空", { exact: true }).waitFor({ state: "visible", timeout: 5000 });
    } finally {
      if (await modal.isVisible().catch(() => false)) {
        await page.keyboard.press("Escape").catch(() => {});
        await modal.waitFor({ state: "hidden", timeout: 3000 }).catch(() => {});
      }
    }
  });

  await check(CASE_TITLES.T1, async () => {
    await attachLabel.waitFor({ state: "visible", timeout: 3000 });
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: 3000 }),
      attachLabel.click(),
    ]);
    const probe = join(outDir, "attach-probe.txt");
    writeFileSync(probe, "browser-tests attach probe\n");
    await chooser.setFiles(probe);
  });

  await check(CASE_TITLES.T2, async () => {
    await attachLabel.waitFor({ state: "visible", timeout: 3000 });
    await plusButton.click();
    const menuAttach = page.getByRole("menuitem", { name: "添加附件" });
    if (await menuAttach.count() !== 0) {
      throw new Error("「+」菜单仍残留「添加附件」项");
    }
    const goalItem = page.getByRole("menuitem", { name: "会话目标" });
    await goalItem.waitFor({ state: "visible", timeout: 3000 });
    await page.keyboard.press("Escape");
    await goalItem.waitFor({ state: "hidden", timeout: 3000 });
  });

  await check(CASE_TITLES.T3, async () => {
    await page.getByRole("button", { name: "移除 attach-probe.txt" }).waitFor({ state: "visible", timeout: 3000 });
    const retry = await page.getByRole("button", { name: "继续上传 attach-probe.txt" }).count();
    if (retry !== 0) throw new Error("chip 进入了 error 态(出现重试按钮),stub 上传本应 done");
    const uploads = await page.evaluate(() => window.__uploads);
    if (!uploads.includes("attach-probe.txt")) throw new Error(`onUpload 未收到文件: ${JSON.stringify(uploads)}`);
  });

  await check(CASE_TITLES.T4, async () => {
    const info = await page.evaluate(() => {
      const labels = Array.from(document.querySelectorAll("label[for]"));
      for (const label of labels) {
        const input = document.getElementById(label.htmlFor);
        if (input instanceof HTMLInputElement && input.type === "file") {
          return {
            hasAccept: input.hasAttribute("accept"),
            display: getComputedStyle(input).display,
            tabIndex: input.tabIndex,
          };
        }
      }
      // 菜单闭合时 label 不在 DOM;input 常驻,退化为直接找 input。
      const input = document.querySelector('input[type="file"]');
      if (!(input instanceof HTMLInputElement)) return null;
      return {
        hasAccept: input.hasAttribute("accept"),
        display: getComputedStyle(input).display,
        tabIndex: input.tabIndex,
      };
    });
    if (!info) throw new Error("找不到 file input");
    if (info.hasAccept) throw new Error("file input 挂了 accept 白名单(会灰掉国产内核选择器)");
    if (info.display === "none") throw new Error("file input 是 display:none(国产内核会吞掉激活)");
    if (info.tabIndex !== -1) throw new Error(`file input tabindex=${info.tabIndex},应为 -1`);
  });

  await check(CASE_TITLES.T27, async () => {
    const textarea = primaryComposer.getByPlaceholder("给从简发消息…");
    await textarea.fill("保留这段正文");
    const pasteResult = await textarea.evaluate((element) => {
      const png = Uint8Array.from(
        atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="),
        (char) => char.charCodeAt(0),
      );
      const transfer = new DataTransfer();
      transfer.items.add(new File([png], "paste-probe.png", { type: "image/png" }));
      transfer.setData("text/plain", "不应进入正文");
      transfer.setData("text/html", "<b>不应进入正文</b>");
      const event = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: transfer,
      });
      const dispatched = element.dispatchEvent(event);
      return { defaultPrevented: event.defaultPrevented, dispatched };
    });
    if (!pasteResult.defaultPrevented || pasteResult.dispatched) {
      throw new Error(`图片 paste 未阻止默认行为:${JSON.stringify(pasteResult)}`);
    }
    await page.getByRole("button", { name: "移除 paste-probe.png" }).waitFor({ state: "visible", timeout: 3000 });
    const retry = await page.getByRole("button", { name: "继续上传 paste-probe.png" }).count();
    if (retry !== 0) throw new Error("粘贴图片 chip 进入了 error 态");
    const state = await page.evaluate(() => ({
      value: document.querySelector("textarea")?.value,
      uploads: window.__uploads.filter((name) => name === "paste-probe.png"),
    }));
    if (state.value !== "保留这段正文") throw new Error(`粘贴图片污染正文:${JSON.stringify(state.value)}`);
    if (state.uploads.length !== 1) {
      throw new Error(`粘贴图片上传次数=${state.uploads.length},应为 1:${JSON.stringify(state.uploads)}`);
    }
  });

  await check(CASE_TITLES.T5, async () => {
    const root = page.locator("#timeline-user-root");
    await root.getByText("EXACT_DEFERRED_USER_MARKER").waitFor({ state: "visible", timeout: 3000 });
    await root.getByRole("button", { name: "继续", exact: true }).click();
    const state = await page.evaluate(() => window.__lazyTimeline);
    if (state.userFetches !== 1) throw new Error(`user payload fetch 次数=${state.userFetches},应为 1`);
    const { continuationText, ...original } = state.userContinuation ?? {};
    const expected = JSON.stringify({
      id: "deferred-user-probe",
      text: "EXACT_DEFERRED_USER_MARKER",
      modelText: "EXACT_MODEL_VISIBLE_PROMPT",
      retryFilename: "exact-retry.txt",
    });
    if (JSON.stringify(original) !== expected) {
      throw new Error(`继续未保留精确 user payload:${JSON.stringify(state.userContinuation)}`);
    }
    if (continuationText === "EXACT_MODEL_VISIBLE_PROMPT" ||
        !continuationText?.includes("EXACT_MODEL_VISIBLE_PROMPT") ||
        !continuationText?.includes("不要重新执行已经完成的步骤")) {
      throw new Error(`继续误重放原请求或丢失精确目标:${JSON.stringify(state.userContinuation)}`);
    }
  });

  await check(CASE_TITLES.T6, async () => {
    const root = page.locator("#timeline-agent-root");
    await root.getByText("终端").waitFor({ state: "visible", timeout: 3000 });
    await root.locator("button").first().click();
    await root.getByText("EXACT_AGENT_PROCESS_MARKER").waitFor({ state: "visible", timeout: 3000 });
    const state = await page.evaluate(() => window.__lazyTimeline);
    if (state.tapeFetches !== 1) throw new Error(`tape payload fetch 次数=${state.tapeFetches},应为 1`);
    const expected = JSON.stringify({
      tapeId: "tape-browser-probe",
      ordinal: 7,
      recordId: "deferred-tool-probe",
      role: "tool",
    });
    if (JSON.stringify(state.tapeFetch) !== expected) {
      throw new Error(`tape payload 定位键漂移:${JSON.stringify(state.tapeFetch)}`);
    }
  });

  await check(CASE_TITLES.T7, async () => {
    await plusButton.click();
    const goalItem = page.getByRole("menuitem", { name: "会话目标" });
    await goalItem.waitFor({ state: "visible", timeout: 3000 });
    await goalItem.click();
    const chip = primaryComposer.getByTestId("composer-goal-draft-chip");
    await chip.waitFor({ state: "visible", timeout: 3000 });
    await primaryComposer.getByTestId("composer-goal-draft-dismiss").click();
    await chip.waitFor({ state: "hidden", timeout: 3000 });
  });

  async function scrollTimelineDiagnostic(stage) {
    return page.evaluate((currentStage) => {
      const state = window.__scrollTimeline;
      const scroller = document.querySelector("#timeline-scroll-root .timeline-scroll-probe");
      const row = state.anchor
        ? Array.from(document.querySelectorAll("#timeline-scroll-root [data-chat-virtual-key]"))
          .find((candidate) => candidate.getAttribute("data-chat-virtual-key") === state.anchor.key)
        : null;
      const wrapper = row?.closest("[data-index]");
      const button = document.querySelector(
        "#timeline-scroll-root [data-testid='history-page-loader'] button",
      );
      return {
        stage: currentStage,
        calls: [...state.calls],
        mergedPages: state.mergedPages,
        messageCount: state.messageCount,
        loading: state.loading,
        anchor: state.anchor,
        rowMissing: row === null,
        currentDataIndex: wrapper?.getAttribute("data-index") ?? null,
        currentTop: row instanceof HTMLElement && scroller instanceof HTMLElement
          ? row.getBoundingClientRect().top - scroller.getBoundingClientRect().top
          : null,
        scrollTop: scroller instanceof HTMLElement ? scroller.scrollTop : null,
        scrollHeight: scroller instanceof HTMLElement ? scroller.scrollHeight : null,
        buttonAriaBusy: button?.getAttribute("aria-busy") ?? null,
        buttonText: button?.textContent ?? null,
      };
    }, stage);
  }
  await check(CASE_TITLES.T8, async () => {
    const root = page.locator("#timeline-scroll-root .timeline-scroll-probe");
    await root.waitFor({ state: "visible", timeout: 3000 });
    const overflowAnchor = await root.evaluate((node) => getComputedStyle(node).overflowAnchor);
    if (overflowAnchor !== "none") {
      throw new Error(`history scroller overflow-anchor=${overflowAnchor},应为 none`);
    }
    await page.evaluate(() => {
      const node = document.querySelector("#timeline-scroll-root .timeline-scroll-probe");
      if (!(node instanceof HTMLElement)) throw new Error("missing scroll probe");
      node.scrollTop = 80;
    });
    await page.waitForTimeout(50);
    const rootBox = await root.boundingBox();
    if (!rootBox) throw new Error("scroll probe has no layout box");
    await root.dispatchEvent("pointerdown", {
      pointerType: "mouse",
      pointerId: 77,
      button: 0,
      buttons: 1,
      clientX: rootBox.x + rootBox.width - 1,
      clientY: rootBox.y + 30,
    });
    await page.evaluate(() => {
      window.dispatchEvent(new PointerEvent("pointercancel", { pointerType: "mouse", pointerId: 77 }));
      const node = document.querySelector("#timeline-scroll-root .timeline-scroll-probe");
      if (!(node instanceof HTMLElement)) throw new Error("missing scroll probe");
      node.scrollTop = 0;
    });
    await page.waitForTimeout(180);
    const afterCancel = await page.evaluate(() => window.__scrollTimeline.calls);
    if (afterCancel.length !== 0) {
      throw new Error(`pointercancel 后程序滚动被误判为手势:${JSON.stringify(afterCancel)}`);
    }
    // A complete wheel/inertia burst is navigation only. It must reveal the
    // explicit boundary without admitting any history request.
    await root.evaluate((node) => {
      node.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      node.dispatchEvent(new WheelEvent("wheel", { deltaY: -80, bubbles: true }));
    });
    await page.waitForTimeout(200);
    const afterInertia = await page.evaluate(() => window.__scrollTimeline.calls);
    if (afterInertia.length !== 0) {
      throw new Error(`上滑错误触发了历史请求:${JSON.stringify(afterInertia)}`);
    }
    const loadButton = root.getByRole("button", { name: "查看更早历史记录" });
    await loadButton.waitFor({ state: "visible", timeout: 3000 });
    const restorePageScrollT8 = await pinPageScroll(page);
    await loadButton.click();
    try {
      await page.waitForFunction(() => window.__scrollTimeline.mergedPages === 1, null, { timeout: 3000 });
    } catch (err) {
      const diagnostic = await scrollTimelineDiagnostic("merged-pages");
      throw new Error(`${err.message}; diagnostic=${JSON.stringify(diagnostic)}`);
    }
    try {
      await page.waitForFunction(() => {
        const button = document.querySelector("#timeline-scroll-root [data-testid='history-page-loader'] button");
        return button instanceof HTMLButtonElement && button.getAttribute("aria-busy") === "false";
      }, null, { timeout: 3000 });
    } catch (err) {
      const diagnostic = await scrollTimelineDiagnostic("loader-idle");
      throw new Error(`${err.message}; diagnostic=${JSON.stringify(diagnostic)}`);
    }
    const afterClick = await page.evaluate(() => window.__scrollTimeline.calls);
    if (JSON.stringify(afterClick) !== JSON.stringify(["cursor-200"])) {
      throw new Error(`单次点击未严格加载一页:${JSON.stringify(afterClick)}`);
    }
    await restorePageScrollT8();
    const capturedAnchor = await page.evaluate(() => window.__scrollTimeline.anchor);
    if (!capturedAnchor) throw new Error("生产分页回调未捕获可见锚点");
    const afterAnchor = root.locator(`[data-chat-virtual-key="${capturedAnchor.key}"]`);
    const afterBox = await afterAnchor.boundingBox();
    const afterRootBox = await root.boundingBox();
    if (!afterBox || !afterRootBox) throw new Error("tail anchor disappeared after older page merge");
    const delta = Math.abs((afterBox.y - afterRootBox.y) - capturedAnchor.top);
    if (delta > 2) {
      const diagnostic = await page.evaluate(() => ({
        captured: window.__scrollTimeline.anchor,
        scrollTop: document.querySelector("#timeline-scroll-root .timeline-scroll-probe")?.scrollTop,
        scrollHeight: document.querySelector("#timeline-scroll-root .timeline-scroll-probe")?.scrollHeight,
      }));
      throw new Error(`插页后可见锚点跳动 ${delta.toFixed(2)}px，应 ≤2px; ${JSON.stringify({ capturedAnchor, afterRelativeTop: afterBox.y - afterRootBox.y, diagnostic })}`);
    }

    // Force the first latest record out of Virtuoso overscan and back using
    // programmatic scroll only. A remount must never refetch a resident page.
    await page.evaluate(() => {
      const node = document.querySelector("#timeline-scroll-root .timeline-scroll-probe");
      if (!(node instanceof HTMLElement)) throw new Error("missing scroll probe");
      node.scrollTop = node.scrollHeight;
    });
    await page.waitForTimeout(150);
    await page.evaluate(() => {
      const node = document.querySelector("#timeline-scroll-root .timeline-scroll-probe");
      if (!(node instanceof HTMLElement)) throw new Error("missing scroll probe");
      node.scrollTop = 0;
    });
    await page.waitForTimeout(300);
    const state = await page.evaluate(() => window.__scrollTimeline);
    if (JSON.stringify(state.calls) !== JSON.stringify(["cursor-200"])) {
      throw new Error(`虚拟 remount 重复请求了 cursor:${JSON.stringify(state.calls)}`);
    }
    if (state.messageCount !== 163) {
      throw new Error(`首批记录未常驻:messageCount=${state.messageCount},应为163`);
    }
  });

  await check(CASE_TITLES.T9, async () => {
    const root = page.locator("#timeline-scroll-root .timeline-scroll-probe");
    await root.hover();
    await page.mouse.wheel(0, -120);
    await page.waitForTimeout(200);
    const afterWheel = await page.evaluate(() => window.__scrollTimeline.calls);
    if (JSON.stringify(afterWheel) !== JSON.stringify(["cursor-200"])) {
      throw new Error(`第二次上滑错误触发请求:${JSON.stringify(afterWheel)}`);
    }
    await root.getByRole("button", { name: "查看更早历史记录" }).click();
    await page.waitForFunction(() => window.__scrollTimeline.mergedPages === 2, null, { timeout: 3000 });
    await page.waitForTimeout(200);
    const state = await page.evaluate(() => window.__scrollTimeline);
    if (JSON.stringify(state.calls) !== JSON.stringify(["cursor-200", "cursor-100"])) {
      throw new Error(`cursor 顺序/次数错误:${JSON.stringify(state.calls)}`);
    }
    if (state.messageCount !== 227) {
      throw new Error(`第二批合并后真实记录有丢失/替换:messageCount=${state.messageCount},应为227`);
    }
  });

  await check(CASE_TITLES.T10, async () => {
    const root = page.locator("#timeline-archive-root .timeline-scroll-probe");
    await root.waitFor({ state: "visible", timeout: 3000 });
    await root.evaluate((node) => { node.scrollTop = 0; });
    await page.waitForTimeout(200);
    if ((await page.evaluate(() => window.__archiveTimeline.calls)) !== 0) {
      throw new Error("归档会话滚到顶部时错误自动请求");
    }
    const button = root.getByTestId("history-page-loader").getByRole("button");
    const restorePageScrollT10 = await pinPageScroll(page);
    await button.click();
    await page.waitForFunction(() => window.__archiveTimeline.mergedPages === 1, null, { timeout: 3000 });
    await page.waitForFunction(() => {
      const button = document.querySelector("#timeline-archive-root [data-testid='history-page-loader'] button");
      return button instanceof HTMLButtonElement && button.getAttribute("aria-busy") === "false";
    }, null, { timeout: 3000 });
    await restorePageScrollT10();
    const capturedAnchor = await page.evaluate(() => window.__archiveTimeline.anchor);
    if (!capturedAnchor) throw new Error("归档分页回调未捕获可见锚点");
    await page.waitForFunction(({ key, top }) => {
      const root = document.querySelector("#timeline-archive-root .timeline-scroll-probe");
      const anchor = document.querySelector(`#timeline-archive-root [data-chat-virtual-key="${key}"]`);
      if (!(root instanceof HTMLElement) || !(anchor instanceof HTMLElement)) return false;
      return Math.abs(
        (anchor.getBoundingClientRect().top - root.getBoundingClientRect().top) - top,
      ) <= 2;
    }, capturedAnchor, { timeout: 3000 });
    const afterAnchor = root.locator(`[data-chat-virtual-key="${capturedAnchor.key}"]`);
    const afterBox = await afterAnchor.boundingBox();
    const afterRootBox = await root.boundingBox();
    if (!afterBox || !afterRootBox) throw new Error("归档前插 80 行后原锚点被虚拟列表丢失");
    const delta = Math.abs((afterBox.y - afterRootBox.y) - capturedAnchor.top);
    if (delta > 2) {
      const diagnostic = await page.evaluate(() => ({
        scrollTop: document.querySelector("#timeline-archive-root .timeline-scroll-probe")?.scrollTop,
        scrollHeight: document.querySelector("#timeline-archive-root .timeline-scroll-probe")?.scrollHeight,
      }));
      throw new Error(`归档前插后可见锚点跳动 ${delta.toFixed(2)}px，应 ≤2px; ${JSON.stringify({ capturedAnchor, afterRelativeTop: afterBox.y - afterRootBox.y, diagnostic })}`);
    }
    const state = await page.evaluate(() => window.__archiveTimeline);
    if (state.calls !== 1 || state.messageCount !== 200) {
      throw new Error(`归档单击加载契约错误:${JSON.stringify(state)}`);
    }
  });

  async function expandPaintAnchorWindow() {
    const root = page.locator("#timeline-paint-anchor-root .timeline-scroll-probe");
    const restore = await pinPageScroll(page);
    try {
      for (let step = 0; step < 4; step += 1) {
        const count = await page.evaluate(() => window.__paintAnchor.snapshot().windowCount);
        if (count >= 160) return count;
        const clicked = await page.evaluate(() => {
          const button = document.querySelector(
            "#timeline-paint-anchor-root [data-testid='history-page-loader'] button",
          );
          if (!(button instanceof HTMLButtonElement) || button.disabled) return false;
          button.click();
          return true;
        });
        if (!clicked) {
          throw new Error(`画窗扩窗第 ${step} 步没有可点加载按钮, windowCount=${count}`);
        }
        try {
          await page.waitForFunction(
            (prev) => window.__paintAnchor.snapshot().windowCount > prev,
            count,
            { timeout: 2000 },
          );
        } catch (err) {
          const now = await page.evaluate(() => window.__paintAnchor.snapshot());
          throw new Error(`画窗扩窗第 ${step} 步 windowCount 未增加: ${count} → ${JSON.stringify(now)}; ${err.message}`);
        }
      }
    } finally {
      await restore();
    }
    return page.evaluate(() => window.__paintAnchor.snapshot().windowCount);
  }

  // armSticky 会 bumpPaint 触发一次 React 渲染;若紧接着在同一任务里写 scrollTop,该渲染会先于
  // scroll 事件提交,MessageList 只能拿到贴底时捕获的旧锚点做校正(真 App 里 following 只在
  // scroll 事件内翻转,不存在这种顺序)。等两帧让 arm 的渲染落地,再做用户滚动。
  async function settlePaintFrames() {
    await page.evaluate(() => new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined)));
    }));
  }

  await check(CASE_TITLES.T52, async () => {
    await page.evaluate(() => window.__mountPaintProbes());
    const root = page.locator("#timeline-paint-anchor-root .timeline-scroll-probe");
    await root.waitFor({ state: "visible", timeout: 3000 });
    await expandPaintAnchorWindow();
    await page.evaluate(() => window.__paintAnchor.armSticky());
    try {
      await page.waitForFunction(() => {
        const snap = window.__paintAnchor.snapshot();
        // 画窗启用契约(timelinePaint.ts):PAINT_MIN_ITEMS=12、overscan 1.5 视口;400px 视口下
        // 稳定画窗 = 12 行(旧夹具 >=50 对应已废弃的 PAINT_MIN_ITEMS=36 常量)。
        return snap.following && snap.windowCount >= 160 && snap.paintCount >= 12 && snap.paintCount < snap.windowCount;
      }, null, { timeout: 3000 });
    } catch (err) {
      const snap = await page.evaluate(() => window.__paintAnchor.snapshot());
      throw new Error(`贴底后画窗未启用: ${err.message}; snap=${JSON.stringify(snap)}`);
    }
    await settlePaintFrames();
    // 尾窗 = PAINT_MIN_ITEMS(12)行 + 1.5 视口 overscan;-80px 已不足以让画窗离开尾窗
    // (旧 PAINT_MIN_ITEMS=36 时代的写法)。改为把视口顶落到尾窗首行上方 200px:视口上部是
    // 估高 spacer、首行可见于 y≈200,旧尾窗不再覆盖视口 → 画窗必须切到滚动窗;首行就是
    // "上滑前可见的那条消息",其像素位置在 spacer 估高变真实高度时不得跳动。
    const before = await page.evaluate(() => {
      const scroller = document.querySelector("#timeline-paint-anchor-root .timeline-scroll-probe");
      const first = scroller?.querySelector("[data-chat-virtual-key]");
      if (!(scroller instanceof HTMLElement) || !(first instanceof HTMLElement)) {
        throw new Error("missing paint scroller / first painted row");
      }
      const firstOffset =
        first.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
      window.__paintAnchor.userScrollBy(Math.max(0, firstOffset - 200) - scroller.scrollTop);
      return window.__paintAnchor.snapshot();
    });
    if (!before.key || before.top == null) {
      throw new Error(`unfollow 前未捕获可见锚点:${JSON.stringify(before)}`);
    }
    if (before.top < 0 || before.top > before.clientHeight) {
      throw new Error(`unfollow 前锚点不在视口内:${JSON.stringify(before)}`);
    }
    try {
      await page.waitForFunction((prev) => {
        const now = window.__paintAnchor.snapshot();
        return !now.following && (now.spacerTop !== prev.spacerTop || now.paintCount !== prev.paintCount);
      }, before, { timeout: 3000 });
    } catch (err) {
      const now = await page.evaluate(() => window.__paintAnchor.snapshot());
      throw new Error(`画窗未从尾窗切走: ${err.message}; before=${JSON.stringify(before)}; now=${JSON.stringify(now)}`);
    }
    const afterTop = await page.evaluate((key) => window.__paintAnchor.rowTop(key), before.key);
    const after = await page.evaluate(() => window.__paintAnchor.snapshot());
    if (after.following) {
      throw new Error(`画窗切换后仍处于贴底:${JSON.stringify(after)}`);
    }
    if (afterTop == null) {
      throw new Error(`画窗切换后锚点行丢失:${JSON.stringify({ before, after })}`);
    }
    const delta = Math.abs(afterTop - before.top);
    if (delta > 2) {
      throw new Error(`follow→unfollow 画窗切换锚点跳动 ${delta.toFixed(2)}px，应 ≤2px; ${JSON.stringify({ before, after, afterTop })}`);
    }
  });

  await check(CASE_TITLES.T53, async () => {
    await page.evaluate(() => window.__mountPaintProbes());
    const root = page.locator("#timeline-paint-anchor-root .timeline-scroll-probe");
    await root.waitFor({ state: "visible", timeout: 3000 });
    await expandPaintAnchorWindow();
    await page.evaluate(() => window.__paintAnchor.armSticky());
    await page.waitForFunction(() => window.__paintAnchor.snapshot().following === true, null, { timeout: 3000 });
    await settlePaintFrames();
    await page.evaluate(() => {
      const node = document.querySelector("#timeline-paint-anchor-root .timeline-scroll-probe");
      if (!(node instanceof HTMLElement)) throw new Error("missing paint scroller");
      window.__paintAnchor.userScrollBy(-(Math.max(0, node.scrollTop - 12000)));
    });
    await page.waitForFunction(() => window.__paintAnchor.snapshot().following === false, null, { timeout: 3000 });
    await settlePaintFrames();
    let sawPaintSlide = false;
    // 每步 500px < 1.5 视口 overscan(600px):滚动后视口仍与已挂载行相邻,snapshot 捕到的
    // 首个挂载行在画窗滑动后必须仍挂载且不动(旧 2500px 步长对应已废弃的 36 行最小画窗,
    // 在 12 行画窗下会整段越过已挂载区,锚点必卸,不是产品契约)。6 步共 3000px ≈ 12 行,
    // 足以越过 PAINT_HYSTERESIS_ITEMS=3 触发至少一次画窗滑动。
    for (let step = 0; step < 6; step += 1) {
      const before = await page.evaluate(() => {
        window.__paintAnchor.userScrollBy(-500);
        return window.__paintAnchor.snapshot();
      });
      if (!before.key || before.top == null) {
        throw new Error(`上滑第 ${step} 步未捕获锚点:${JSON.stringify(before)}`);
      }
      await page.waitForTimeout(80);
      const after = await page.evaluate((key) => ({
        snap: window.__paintAnchor.snapshot(),
        top: window.__paintAnchor.rowTop(key),
      }), before.key);
      if (after.snap.following) {
        throw new Error(`继续上滑后错误恢复贴底:${JSON.stringify({ step, before, after })}`);
      }
      const paintSlid = after.snap.spacerTop !== before.spacerTop || after.snap.paintCount !== before.paintCount;
      if (paintSlid) sawPaintSlide = true;
      if (after.top == null) {
        if (paintSlid) {
          throw new Error(`画窗滑动后可见锚点被卸:${JSON.stringify({ step, before, after })}`);
        }
        continue;
      }
      const delta = Math.abs(after.top - before.top);
      if (delta > 2) {
        throw new Error(`画窗滑动锚点跳动 ${delta.toFixed(2)}px，应 ≤2px; ${JSON.stringify({ step, before, after })}`);
      }
    }
    if (!sawPaintSlide) {
      throw new Error("继续上滑未观察到画窗滑动，无法证明 spacer 切换不跳");
    }
  });

  await check(CASE_TITLES.T54, async () => {
    await page.evaluate(() => window.__mountPaintProbes());
    const root = page.locator("#timeline-estimate-anchor-root .timeline-scroll-probe");
    await root.waitFor({ state: "visible", timeout: 3000 });
    const before = await page.evaluate(() => {
      window.__estimateAnchor.armSticky();
      window.__estimateAnchor.userScrollBy(-120);
      return window.__estimateAnchor.snapshot();
    });
    const grown = await page.evaluate(() => window.__estimateAnchor.growAboveViewport(220));
    if (!grown) {
      throw new Error(`短会话未找到视口上方行可增高:${JSON.stringify(before)}`);
    }
    if (!before.key || before.top == null) {
      throw new Error(`短会话未捕获可见锚点:${JSON.stringify(before)}`);
    }
    await page.waitForTimeout(80);
    const afterTop = await page.evaluate((key) => window.__estimateAnchor.rowTop(key), before.key);
    const after = await page.evaluate(() => window.__estimateAnchor.snapshot());
    if (after.following) {
      throw new Error(`短会话估高结算后错误恢复贴底:${JSON.stringify(after)}`);
    }
    if (afterTop == null) {
      throw new Error(`短会话估高结算后锚点丢失:${JSON.stringify({ before, after })}`);
    }
    const delta = Math.abs(afterTop - before.top);
    if (delta > 2) {
      throw new Error(`短会话估高变真实高度锚点跳动 ${delta.toFixed(2)}px，应 ≤2px; ${JSON.stringify({ before, after, afterTop })}`);
    }
    const dist = after.scrollHeight - after.scrollTop - after.clientHeight;
    if (dist < 8) {
      throw new Error(`短会话估高结算把内容推到底部: dist=${dist}; ${JSON.stringify({ before, after })}`);
    }
  });

  await check(CASE_TITLES.T60, async () => {
    await page.evaluate(() => window.__mountPaintProbes());
    const root = page.locator("#timeline-paint-anchor-root .timeline-scroll-probe");
    await root.waitFor({ state: "visible", timeout: 3000 });
    await expandPaintAnchorWindow();
    await page.evaluate(() => window.__paintAnchor.armSticky());
    try {
      await page.waitForFunction(() => {
        const snap = window.__paintAnchor.snapshot();
        return snap.following && snap.windowCount >= 160 && snap.paintCount >= 12 && snap.paintCount < snap.windowCount;
      }, null, { timeout: 3000 });
    } catch (err) {
      const snap = await page.evaluate(() => window.__paintAnchor.snapshot());
      throw new Error(`贴底后画窗未启用: ${err.message}; snap=${JSON.stringify(snap)}`);
    }
    await settlePaintFrames();
    // 离底后追加一条乐观 user 行(与 App 发送同形:local/sending),不滚动、不 follow。
    // 断言:该行立刻挂载并渲染正文、底 spacer 为 0(end 吸收到尾部)、画窗不缩、
    // 不误恢复贴底、原可见锚点像素不跳。
    const appendAndAssert = async (label, stable) => {
      const appendedKey = await page.evaluate(() => window.__paintAnchor.appendUserRow("PAINT_TAIL_APPEND_ROW"));
      if (!appendedKey) throw new Error(`${label}: appendUserRow 未返回 virtual key`);
      try {
        await page.waitForFunction((key) => {
          const row = document.querySelector(`#timeline-paint-anchor-root [data-chat-virtual-key="${key}"]`);
          return row instanceof HTMLElement;
        }, appendedKey, { timeout: 3000 });
      } catch (err) {
        const now = await page.evaluate(() => window.__paintAnchor.snapshot());
        throw new Error(`${label}: 离底后新追加的 user 行落在底 spacer 未渲染: ${err.message}; before=${JSON.stringify(stable)}; now=${JSON.stringify(now)}`);
      }
      await settlePaintFrames();
      const after = await page.evaluate(() => window.__paintAnchor.snapshot());
      if (after.following) throw new Error(`${label}: 追加后错误恢复贴底:${JSON.stringify(after)}`);
      if (after.windowCount !== stable.windowCount + 1) {
        throw new Error(`${label}: 追加后 windowCount 应 +1: ${stable.windowCount} → ${after.windowCount}`);
      }
      const bottomSpacer = await page.evaluate(() => {
        const spacer = document.querySelector("#timeline-paint-anchor-root [data-testid='timeline-paint-spacer-bottom']");
        return spacer instanceof HTMLElement ? spacer.getBoundingClientRect().height : 0;
      });
      if (bottomSpacer > 0) {
        throw new Error(`${label}: 追加后底 spacer 仍有 ${bottomSpacer}px:新行未被画窗 end 吸收; ${JSON.stringify({ stable, after })}`);
      }
      if (after.paintCount < stable.paintCount) {
        throw new Error(`${label}: 追加后画窗收缩: paintCount ${stable.paintCount} → ${after.paintCount}`);
      }
      const anchorTop = await page.evaluate((key) => window.__paintAnchor.rowTop(key), stable.key);
      if (anchorTop == null) throw new Error(`${label}: 追加后原可见锚点行丢失:${JSON.stringify({ stable, after })}`);
      const delta = Math.abs(anchorTop - stable.top);
      if (delta > 2) {
        throw new Error(`${label}: 追加吸收 end 时可见锚点跳动 ${delta.toFixed(2)}px，应 ≤2px; ${JSON.stringify({ stable, after, anchorTop })}`);
      }
      const text = await page.evaluate((key) => {
        const row = document.querySelector(`#timeline-paint-anchor-root [data-chat-virtual-key="${key}"]`);
        return row ? row.textContent : null;
      }, appendedKey);
      if (!text || !text.includes("PAINT_TAIL_APPEND_ROW")) {
        throw new Error(`${label}: 追加行已挂载但正文未渲染: ${JSON.stringify(text)}`);
      }
      return after;
    };
    const unfollowBy = async (delta) => {
      const moved = await page.evaluate((d) => {
        window.__paintAnchor.userScrollBy(d);
        return window.__paintAnchor.snapshot();
      }, delta);
      if (!moved.key || moved.top == null) throw new Error(`离底 ${delta}px 后未捕获可见锚点:${JSON.stringify(moved)}`);
      await page.waitForFunction(() => window.__paintAnchor.snapshot().following === false, null, { timeout: 3000 });
      await settlePaintFrames();
      const stable = await page.evaluate(() => window.__paintAnchor.snapshot());
      if (stable.following) throw new Error(`离底 ${delta}px 后仍贴底:${JSON.stringify(stable)}`);
      if (stable.paintCount !== moved.paintCount || stable.spacerTop !== moved.spacerTop) {
        throw new Error(`离底 ${delta}px 不应让画窗滑动(前提失效):${JSON.stringify({ moved, stable })}`);
      }
      return stable;
    };
    // (A) 距底 80px:模型内旧尾窗未覆盖视口 → 画窗随追加整体后移一位(start+1)。修复前
    //     ResizeObserver effect 在 messages.length 变化时用已位移的 DOM 重捕锚点,span 校正
    //     误判「未动」被跳过,视口内容上跳一行间距(16px)。
    await appendAndAssert("A(-80)", await unfollowBy(-80));
    // (B) 再上移 420px(距底约 500px):旧尾窗仍覆盖视口、end 只 +1(< PAINT_HYSTERESIS_ITEMS)。
    //     修复前 selectPaintRange 的 hysteresis 保住旧 end,新行只落到底 spacer,滚动前不渲染。
    await appendAndAssert("B(-500)", await unfollowBy(-420));
  });

  await check(CASE_TITLES.T61, async () => {
    await page.evaluate(() => window.__mountHudProbe());
    const probe = page.locator("#hud-refresh-root [data-testid='hud-refresh-probe']");
    await probe.waitFor({ state: "visible", timeout: 3000 });
    // (a) sending=false(刷新形态)下当前轮有未完成任务 → HUD 钉住并显示进度与待办。
    const tracker = probe.locator("[data-testid='hud-refresh-tracker']");
    await tracker.getByText("任务列表 1/2", { exact: true }).waitFor({ state: "visible", timeout: 3000 });
    await tracker.getByText("容器重建后真机验证", { exact: true }).waitFor({ state: "visible", timeout: 3000 });
    // (b) 邻居行仍在:用户「继续」与终稿「已处理完毕。」
    await probe.getByText("继续", { exact: true }).first().waitFor({ state: "visible", timeout: 3000 });
    await probe.getByText("已处理完毕。", { exact: true }).waitFor({ state: "visible", timeout: 3000 });
    // (c) 整棵时间线未被畸形行打穿。
    if ((await probe.getByText("会话内容渲染失败", { exact: true }).count()) !== 0) {
      throw new Error("畸形 agent-group 打穿 SessionTimelineBoundary:整棵时间线渲染失败");
    }
    if ((await probe.locator("[data-testid='timeline-fatal-error']").count()) !== 0) {
      throw new Error("畸形 agent-group 触发 timeline-fatal-error");
    }
    // (d) 同轮两条 agent-group(含畸形 ag-bad-steps)并入一张团队面板行(key=ag-coding);
    //     该行必须仍在列表里且列表未坍塌:畸形成员只能落 per-message MessageBoundary,不吞整行。
    const teamRow = probe.locator("[data-chat-virtual-key='ag-coding']");
    if ((await teamRow.count()) !== 1) {
      throw new Error(`含畸形成员的团队面板行未渲染: count=${await teamRow.count()}`);
    }
    const rowCount = await probe.locator("[data-chat-virtual-key]").count();
    if (rowCount < 4) {
      throw new Error(`时间线行数异常(应含 user/tool/team/assistant): ${rowCount}`);
    }
  });
}
