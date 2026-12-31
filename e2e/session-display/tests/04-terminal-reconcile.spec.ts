// 用例 4(@smoke):发消息 → 回复中途刷新页面 → 断言重连后终态正确收敛。
//   spinner 不永挂;回复或失败卡二选一(reconcile 绑定身份,不冒充/不清等待态)。
// 回归目标:终态收敛错位(容器 autoResumeFromHello 拿上一轮 outcome 冒充终态清空等待)。

import { test, expect } from '../fixtures';
import { config, mintSessionId } from '../lib/env';
import { readReconcileDispatch } from '../lib/pg';
import { pollUntil } from '../lib/poll';
import {
  loginViaUi,
  openSession,
  selectExactModel,
  sendMessage,
  waitForTurnSettled,
  waitForHistoryLoaded,
  SEL,
} from '../lib/ui';

test('@smoke 回复中途刷新:终态正确收敛,spinner 不永挂', async ({ page, api, token, track }) => {
  const cfg = config();
  const userId = await api.currentUserId(token);
  const sid = mintSessionId('reconc');
  const uniq = Date.now().toString(36);
  track(sid);
  const put = await api.putSession(token, sid, { title: `e2e-reconcile-${uniq}`, model: cfg.model });
  expect(put.ok).toBeTruthy();

  await loginViaUi(page);
  await openSession(page, sid);
  await selectExactModel(page, cfg.model);
  track(sid, { expectTurn: true });
  const baseline = await sendMessage(page, `e2e-reconcile-${uniq} 请简短回复一句话`);
  await expect(SEL.userRows(page).filter({ hasText: `e2e-reconcile-${uniq}` })).toHaveCount(1);

  // 本地出队前也会显示「生成中」。必须在有 UI 反馈且这一轮已由服务端准入、尚未终结时刷新。
  const started = await pollUntil(
    async () => {
      const visible = (await SEL.typing(page).count()) > 0 ||
        (await SEL.assistantRows(page).locator('.prose').filter({ hasText: /\S/ }).count()) > 0;
      return visible ? readReconcileDispatch(userId, sid) : null;
    },
    { timeoutMs: 30_000, intervalMs: 300, label: 'visible turn with durable dispatch' },
  );
  expect(started.model).toBe(cfg.model);
  expect(['admitted', 'accepted']).toContain(started.status);

  // 回复中途硬刷新页面(丢前端态,靠重连 + reconcile 收敛)。
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitForHistoryLoaded(page);

  // 终态必收敛。本用例只是 page.reload(),**不断网**(真断网场景在 03),刷新页面又是
  // 最常见的用户动作 —— 收敛结果就应当稳定是 reply。原来接受 'error' 通过,等于把
  // "刷新一下回复就没了"这条用户可见故障写进了合格线。
  const outcome = await waitForTurnSettled(page, { baseline, timeoutMs: Math.max(90_000, cfg.turnTimeoutMs) });
  expect(outcome, '仅刷新页面(未断网)时,终态必须收敛为真实回复').toBe('reply');

  // 流式首字也能让 typing 消失，不能此时抢读历史、随后由 fixture 删掉仍在落库的会话。
  // 强制核对刷新前同一 dispatch、同一 attempt 的真实成功终态和已提交的 tape。
  await expect.poll(() => readReconcileDispatch(userId, sid), {
    timeout: 30_000, message: 'original dispatch must complete and finalize its tape after reload',
  }).toMatchObject({
    id: started.id, attempt: started.attempt, model: cfg.model,
    status: 'terminal', outcome: 'completed', finalized: true,
  });
  await expect(SEL.typing(page)).toHaveCount(0, { timeout: 10_000 });
  await expect(SEL.stopBtn(page)).toHaveCount(0, { timeout: 10_000 });
  await expect(SEL.sendBtn(page)).toBeVisible();

  // API 佐证:必须真有 assistant 终态正文,而不是"服务端至少有 user 行"——
  // 刚通过 UI 发过消息,`messages.length >= 1` 近似恒真,证明不了任何收敛。
  const detail = await api.getSession(token, sid);
  const userRows = detail.messages.filter((m: any) => m.role === 'user');
  expect(userRows.length, '服务端应有本轮 user 行').toBeGreaterThanOrEqual(1);
  const assistantFinals = detail.messages.filter(
    (m: any) => m.role === 'assistant' && String(m.text ?? '').trim(),
  );
  expect(
    assistantFinals.length,
    `服务端应存在 assistant 终态正文(实际 ${detail.messages.length} 条消息、${assistantFinals.length} 条有正文的 assistant)`,
  ).toBeGreaterThanOrEqual(1);
});
