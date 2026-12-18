import sharp from "sharp";
import type { ProductFeatureId } from "../../../packages/web-react/src/lib/productCapabilities.ts";
import { productDHash } from "./mediaRender.ts";
import {
  type ActionTrace,
  PRODUCT_HEIGHT,
  type ScenarioContext,
  WIDTH,
  pause,
  sha256,
} from "./types.ts";

export async function nodeEvidence(
  locator: any,
  selector: string,
  expectedFeatureId: ProductFeatureId,
  step: string,
): Promise<ActionTrace> {
  await locator.waitFor({ state: "visible", timeout: 8000 });
  const evidence = await locator.evaluate((node: Element) => {
    const element = node as HTMLElement;
    const featureNode = element.closest(
      "[data-product-feature]",
    ) as HTMLElement | null;
    const controlNode = element.closest(
      'button, input, select, textarea, a[href], [role="button"], [role="menuitem"], [role="switch"], [role="tab"], [data-product-control]',
    ) as HTMLElement | null;
    const dialog = element.closest('[role="dialog"]') as HTMLElement | null;
    const title = dialog?.querySelector(
      '[data-radix-collection-item], h1, h2, [role="heading"]',
    ) as HTMLElement | null;
    const activeTabs = Array.from(
      (dialog ?? document).querySelectorAll(
        '[role="tab"][aria-selected="true"]',
      ),
    )
      .map((item) => (item.textContent ?? "").trim())
      .filter(Boolean);
    const formControl = element as
      | HTMLInputElement
      | HTMLTextAreaElement
      | HTMLSelectElement;
    const associatedLabel = Array.from(formControl.labels ?? [])
      .map((item) => item.textContent?.trim())
      .find(Boolean);
    return {
      tag: element.tagName.toLowerCase(),
      role: element.getAttribute("role"),
      label:
        element.getAttribute("aria-label") ||
        element.getAttribute("title") ||
        element.getAttribute("placeholder") ||
        associatedLabel ||
        element.getAttribute("name") ||
        (element.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 120) ||
        `${element.tagName.toLowerCase()} control`,
      matchedFeatureId: featureNode?.dataset.productFeature ?? null,
      matchedControl: Boolean(controlNode),
      dialogTitle: title?.textContent?.trim() ?? null,
      activeTabs,
    };
  });
  if (evidence.matchedFeatureId !== expectedFeatureId) {
    throw new Error(
      `${expectedFeatureId} 的动作“${step}”未命中对应真实功能节点；selector=${selector}, matched=${evidence.matchedFeatureId}`,
    );
  }
  return {
    step,
    selector,
    expectedFeatureId,
    assertions: [`visible:${selector}`, `feature:${expectedFeatureId}`],
    ...evidence,
  };
}

export async function tracedClick(
  ctx: ScenarioContext,
  selector: string,
  step: string,
): Promise<void> {
  const locator = ctx.page.locator(selector).first();
  ctx.actions.push(await nodeEvidence(locator, selector, ctx.featureId, step));
  await locator.click();
  await pause(180);
}

export async function tracedFill(
  ctx: ScenarioContext,
  selector: string,
  value: string,
  step: string,
): Promise<void> {
  const locator = ctx.page.locator(selector).first();
  ctx.actions.push(await nodeEvidence(locator, selector, ctx.featureId, step));
  await locator.fill(value);
  await pause(180);
}

export async function tracedSelect(
  ctx: ScenarioContext,
  selector: string,
  value: string,
  step: string,
): Promise<void> {
  const locator = ctx.page.locator(selector).first();
  ctx.actions.push(await nodeEvidence(locator, selector, ctx.featureId, step));
  await locator.selectOption(value);
  await pause(180);
}

export async function tracedFiles(
  ctx: ScenarioContext,
  selector: string,
  name: string,
  mimeType: string,
  body: string,
  step: string,
): Promise<void> {
  const locator = ctx.page.locator(selector).first();
  // 原生 file input 按产品设计隐藏；轨迹证明记录用户实际点击的相邻可见按钮，再向 input 注入脱敏 fixture。
  const controlSelector = `${selector} + button`;
  ctx.actions.push(
    await nodeEvidence(
      ctx.page.locator(controlSelector).first(),
      controlSelector,
      ctx.featureId,
      step,
    ),
  );
  await locator.setInputFiles({ name, mimeType, buffer: Buffer.from(body) });
  await pause(300);
}

export async function assertVisible(
  ctx: ScenarioContext,
  selector: string,
  description: string,
): Promise<void> {
  await ctx.page
    .locator(selector)
    .first()
    .waitFor({ state: "visible", timeout: 8000 });
  ctx.assertions.push(description);
}

export async function stage(ctx: ScenarioContext, label: string): Promise<void> {
  await ctx.page.evaluate(async () => {
    await document.fonts.ready;
  });
  await ctx.page.mouse.move(8, 8);
  // 给懒加载模块、fixture 状态提交和 Chart.js 的 JavaScript 动画完整收敛；仅连续截图
  // 相同还不够，因为“加载前的静止画面”也可能短暂稳定。
  await pause(1_600);
  let previous: Buffer | null = null;
  let product: Buffer | null = null;
  let stableMatches = 0;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const current = await ctx.page.screenshot({
      type: "png",
      animations: "disabled",
      timeout: 60_000,
    });
    if (previous && sha256(previous) === sha256(current)) {
      stableMatches += 1;
      if (stableMatches >= 2) {
        product = current;
        break;
      }
    } else {
      stableMatches = 0;
    }
    previous = current;
    await pause(350);
  }
  if (!product)
    throw new Error(`${ctx.featureId} 的“${label}”在连续截图间仍未稳定`);
  const metadata = await sharp(product).metadata();
  if (metadata.width !== WIDTH || metadata.height !== PRODUCT_HEIGHT)
    throw new Error(`产品截图尺寸错误：${metadata.width}×${metadata.height}`);
  ctx.stages.push({ label, product, dHash: await productDHash(product) });
}

export async function plainClick(
  ctx: ScenarioContext,
  selector: string,
): Promise<void> {
  const locator = ctx.page.locator(selector).first();
  await locator.waitFor({ state: "visible", timeout: 8000 });
  await locator.click();
  await pause(180);
}

export async function openSidebarEntry(
  ctx: ScenarioContext,
  featureId: ProductFeatureId,
  text: string,
): Promise<void> {
  await plainClick(
    ctx,
    `aside button[data-product-feature="${featureId}"]:has-text("${text}")`,
  );
}

export async function openManage(ctx: ScenarioContext): Promise<void> {
  await openSidebarEntry(ctx, "memory-auto-dream", "管理中心");
  await assertVisible(
    ctx,
    '[role="dialog"]:has-text("管理中心")',
    "管理中心已打开",
  );
}

export async function selectDialogTab(
  ctx: ScenarioContext,
  label: string,
): Promise<void> {
  await tracedClick(
    ctx,
    `[role="dialog"] [role="tab"]:has-text("${label}")`,
    `切换到${label}`,
  );
}

export async function selectRichSession(ctx: ScenarioContext): Promise<void> {
  await plainClick(ctx, 'aside button:has-text("季度经营复盘")');
  await assertVisible(ctx, "main", "季度经营复盘会话已打开");
  await ctx.page.waitForFunction(() => {
    const image = Array.from(document.images).find((item) =>
      item.currentSrc.includes("/tutorial-fixture/launch-visual.png"),
    );
    return Boolean(image?.complete && image.naturalWidth > 0);
  });
}

export async function centerInViewport(locator: any): Promise<void> {
  await locator.evaluate((element: Element) =>
    element.scrollIntoView({ behavior: "instant", block: "center" }),
  );
  await pause(180);
}
