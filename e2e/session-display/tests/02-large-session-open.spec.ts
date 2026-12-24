// 用例 2(@smoke,direct-timeline 依赖):预置含 2 MiB 工具记录的 finalized tape → 打开计时。
//   断言:首屏可交互 < 预算(默认 3s);真实最终答复直出;真实工具记录经 Range 惰性水合。
// 未部署迁移 0176(或无 OC_E2E_PG_URL)→ skip-with-reason。
// 回归目标:大会话 20s 白屏 / 挂历史 22-31s。

import { test, expect } from '../fixtures';
import { config, directTimelineRequired, mintSessionId } from '../lib/env';
import { SeedUnavailable, requireDirectTimeline, seedLargeSession, cleanupSeed } from '../lib/seed';
import { loginViaUi, SEL } from '../lib/ui';

const TTI_BUDGET = Number(process.env.OC_E2E_TTI_BUDGET_MS ?? 3000);

// 消除 Playwright DOM 快照/逐帧截屏录制器在本 TTI 计时用例引入的 ~1.2s 主线程观测开销，
// 保持 3s TTI 预算、失败截屏（screenshot: only-on-failure）与失败网络/动作 trace 完整不变。
test.use({
  trace: { mode: 'retain-on-failure', screenshots: false, snapshots: false },
});

// 只取 { page, api }:不依赖会强制登录的 token/track fixture,能力缺失时纯 env 门 skip、零登录。
test('@smoke 大会话打开 < 3s 可交互 + 真实答复直出 + 工具记录惰性水合', async ({ page, api }) => {
  const cfg = config();
  const sid = mintSessionId('large');

  // direct-timeline 门(纯 env 探测,skip 前不登录,不消耗登录限流)。
  try {
    requireDirectTimeline();
  } catch (err) {
    if (err instanceof SeedUnavailable) {
      if (directTimelineRequired()) throw err;
      test.skip(true, `direct-timeline 未部署,跳过大会话用例:${err.message}`);
      return;
    }
    throw err;
  }

  const { userId, token } = await api.login();
  try {
    seedLargeSession(userId, sid);

    await loginViaUi(page);

    const payloadProbe = page.waitForResponse(
      (response) => {
        const request = response.request();
        const url = new URL(response.url());
        return url.pathname.startsWith(`/api/sessions/${sid}/tape/`) &&
          url.pathname.endsWith('/records/0/payload') &&
          request.headers().range === 'bytes=0-0';
      },
      { timeout: 20_000 },
    );

    // 打开计时:导航到会话 → composer 可交互。
    const t0 = Date.now();
    await page.goto(`${cfg.baseUrl}/s/${sid}`, { waitUntil: 'commit' });
    await SEL.composer(page).waitFor({ state: 'visible', timeout: 20_000 });
    const tti = Date.now() - t0;
    expect(tti, `首屏可交互耗时 ${tti}ms 应 < ${TTI_BUDGET}ms(回归:20s 白屏)`).toBeLessThan(TTI_BUDGET);

    // 骨架屏应已消失(不永挂)。
    await expect(SEL.historySkeleton(page)).toHaveCount(0, { timeout: 20_000 });

    await expect(page.getByText('e2e 首屏可见的真实最终答复')).toBeVisible({ timeout: 15_000 });
    // 正向对照代替原来的 `turnProcessCard toHaveCount(0)`:那个 testid 在
    // packages/web-react 里从来不存在(2026-07-26 审计核实),断言恒真。真正要证明的是
    // "首屏拿到的是真实 logical record",于是直接断言真实 assistant 行有正文。
    await expect(
      SEL.assistantRows(page).locator('.prose').filter({ hasText: /\S/ }).first(),
      '首屏必须是真实 logical record(有正文的 assistant 行)',
    ).toBeVisible({ timeout: 15_000 });

    // 已完成轮的工具过程默认折叠在 ProcessDisclosure 内，展开后触发 2 MiB 记录的 Range 惰性水合。
    const processToggle = SEL.processToggle(page).first();
    if (
      (await processToggle.isVisible().catch(() => false)) &&
      (await processToggle.getAttribute('aria-expanded')) === 'false'
    ) {
      await processToggle.click();
    }

    const probe = await payloadProbe;
    expect(probe.status(), '真实大记录必须走 206 Range payload 端点').toBe(206);

    const tool = page.getByRole('button', { name: /^终端\s+e2e-long-output\s+完成$/ });
    await expect(tool, '真实 Bash 工具记录应在 payload 水合后可见').toBeVisible({ timeout: 15_000 });
    await tool.click();
    for (let step = 0; step < 48; step += 1) {
      const more = page.getByRole('button', { name: /^(?:展开全部|继续显示)/ }).first();
      if (!(await more.isVisible().catch(() => false))) break;
      await more.click();
    }
    await expect(
      page.locator('pre').filter({ hasText: 'E2E_TOOL_FINAL_MARKER' }),
      '展开后必须包含 2 MiB payload 的最后标记，禁止截断或摘要替身',
    ).toBeVisible({ timeout: 15_000 });
  } finally {
    await api.deleteSession(token, sid).catch(() => {});
    cleanupSeed(sid);
  }
});
