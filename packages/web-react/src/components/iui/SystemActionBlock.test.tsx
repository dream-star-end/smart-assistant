import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { SystemActionDetail, SystemActionSummary } from '@openclaude/protocol/browser'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ToolCardActionsContext, type SystemActionCardActions } from '../tool/context'
import { useSystemActionReply } from '../composer/useSystemActionReply'
import { IuiBlock } from './IuiBlock'
const id = 'b5be0795-e604-45ee-bd8b-a519324b5cf4'
const code = JSON.stringify({ type: 'system_action', proposalId: id })
function detail(): SystemActionDetail {
  return { id, operationId: 'preferences.patch', title: '更改通知', state: 'prepared', executor: 'master',
    createdAt: Date.now(), updatedAt: Date.now(), expiresAt: Date.now() + 60000, result: null, previewHash: 'preview-frozen-hash',
    preview: { title: '更改通知', description: '只影响后续通知', scope: '当前账号', before: [{ label: '邮件通知', value: '开启' }],
      after: [{ label: '邮件通知', value: '关闭' }], consequences: ['不撤回已发送的通知'], price: { kind: 'none', label: '不产生模型请求' }, destructive: false } }
}
function actions(): SystemActionCardActions {
  return { identityKey: 'fixture-person', getDetail: vi.fn(async () => detail()),
    getConfirmation: vi.fn(async () => ({ detail: detail(), nonce: 'browser-only-confirmation-nonce' })),
    confirm: vi.fn(async (): Promise<SystemActionSummary> => ({ ...detail(), state: 'succeeded', result: { summary: '已关闭邮件通知', completion: 'done' } })),
    deny: vi.fn(async (): Promise<SystemActionSummary> => ({ ...detail(), state: 'denied' })), }
}
function view(a: SystemActionCardActions, raw = code, props: { live?: boolean; readOnly?: boolean } = {}) {
  return <ToolCardActionsContext.Provider value={{ systemActions: a }}><IuiBlock code={raw} {...props} /></ToolCardActionsContext.Provider>
}
afterEach(cleanup)

describe('verified system action sheet', () => {
  it('reads authority details; opening/cancelling the sheet does not execute, explicit confirmation does', async () => {
    const a = actions(); render(view(a))
    await screen.findByText('更改通知')
    expect(a.confirm).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '查看并确认' }))
    let dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('当前账号')).toBeVisible()
    expect(within(dialog).getByText('不撤回已发送的通知')).toBeVisible()
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    expect(a.confirm).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '查看并确认' }))
    dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '确认执行' }))
    await screen.findByText('已关闭邮件通知')
    expect(a.confirm).toHaveBeenCalledExactlyOnceWith(id, { nonce: 'browser-only-confirmation-nonce', previewHash: 'preview-frozen-hash' })
    expect(screen.queryByRole('button', { name: '查看并确认' })).not.toBeInTheDocument()
  })
  it('does not describe an accepted job or an unknown effect as completed', async () => {
    const a = actions()
    a.getDetail = vi.fn(async (): Promise<SystemActionDetail> => ({ ...detail(), state: 'succeeded', preview: null, result: { summary: '后台任务已提交', completion: 'accepted' } }))
    const r = render(view(a))
    await screen.findByText('已提交')
    expect(screen.queryByText('已完成')).not.toBeInTheDocument()
    a.getDetail = vi.fn(async (): Promise<SystemActionDetail> => ({ ...detail(), state: 'unknown', preview: null, result: { summary: '执行结果待核对', completion: 'accepted' } }))
    a.identityKey = 'next-fixture'
    r.rerender(view(a))
    await screen.findByText('结果待核对')
    expect(screen.queryByText('已提交')).not.toBeInTheDocument()
  })
  it('read-only history and streaming never fetch or enable an action', () => {
    const a = actions(); const r = render(view(a, code, { readOnly: true }))
    expect(a.getDetail).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: '查看并确认' })).not.toBeInTheDocument()
    r.rerender(view(a, code, { live: true }))
    expect(a.getDetail).not.toHaveBeenCalled()
  })
  it('repairable JSON, added arguments and nested references cannot create privileged controls', () => {
    for (const raw of [code.replace(/}$/, ',}'), JSON.stringify({ type: 'system_action', proposalId: id, args: { enabled: true } }),
      JSON.stringify({ type: 'tabs', tabs: [{ label: 'x', block: { type: 'system_action', proposalId: id } }] })]) {
      const a = actions(); const r = render(view(a, raw))
      expect(a.getDetail).not.toHaveBeenCalled()
      expect(screen.queryByRole('button', { name: '查看并确认' })).not.toBeInTheDocument()
      r.unmount()
    }
  })
  it('rejects details for another id and masks previous identity data immediately', async () => {
    const a = actions(); const r = render(view(a)); await screen.findByText('更改通知')
    const b = actions(); b.identityKey = 'another-fixture-identity'
    b.getDetail = vi.fn(async (): Promise<SystemActionDetail> => ({ ...detail(), id: 'a5be0795-e604-45ee-bd8b-a519324b5cf4' }))
    r.rerender(view(b))
    expect(screen.queryByText('更改通知')).not.toBeInTheDocument()
    await screen.findByText('这项操作无法核验。')
    expect(screen.queryByRole('button', { name: '查看并确认' })).not.toBeInTheDocument()
  })
  it('transport failure discards the nonce and refreshes an unknown result without resubmission', async () => {
    const a = actions(); let unknown = false
    a.confirm = vi.fn(async () => { unknown = true; throw new Error('lost response') })
    a.getDetail = vi.fn(async (): Promise<SystemActionDetail> => unknown ? { ...detail(), state: 'unknown', preview: null } : detail())
    render(view(a)); await screen.findByText('更改通知')
    fireEvent.click(screen.getByRole('button', { name: '查看并确认' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '确认执行' }))
    await screen.findByText('结果待核对')
    expect(a.confirm).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('button', { name: '查看并确认' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '刷新状态' }))
    await waitFor(() => expect(a.getDetail).toHaveBeenCalledTimes(3))
    expect(a.confirm).toHaveBeenCalledTimes(1)
  })
})

describe("explicit owner approval for the remote reverify card", () => {
  function reverifyActions() {
    const a = actions();
    const d: SystemActionDetail = {
      ...detail(),
      operationId: "admin.pools.antigravity-reverify",
      replySessionId: "web-fixture",
      replyAgentId: "main",
      title: "重新授权并复验远端反重力",
      preview: {
        title: "复验远端反重力 · 示例配置",
        description: "授权当前策略并发起一次真实推理复验。",
        scope: "示例配置 · 第 2 代",
        before: [{ label: "状态", value: "未就绪" }],
        after: [{ label: "验证模型", value: "示例模型" }],
        consequences: ["复验通过后才恢复模型。", "即使验证失败也会保留授权。"],
        price: {
          kind: "usage",
          label: "按实际推理用量计费",
          rates: [{ label: "本轮预算", value: "1.25 积分" }],
        },
        destructive: false,
        riskTier: "high",
      },
    };
    a.getDetail = vi.fn(async () => d);
    a.getConfirmation = vi.fn(async () => ({ detail: d, nonce: "fresh-nonce" }));
    a.confirm = vi.fn(async (): Promise<SystemActionSummary> => ({
      ...d,
      state: "succeeded",
      result: { summary: "已受理复验，尚未确认恢复。", completion: "accepted" },
    }));
    return { a, d };
  }

  it("matches visible and accessible names, reviews costs and risks, and requires a fresh second action after cancellation", async () => {
    const { a, d } = reverifyActions();
    vi.mocked(a.getConfirmation).mockResolvedValueOnce({ detail: d, nonce: "cancelled-nonce" });
    render(view(a));
    const open = await screen.findByRole("button", { name: "查看复验" });
    expect(open).toHaveTextContent("查看复验");
    expect(open).toHaveAttribute("aria-haspopup", "dialog");
    expect(screen.getByText(/本会话输入「确认」/)).toBeVisible();
    expect(screen.getByText("即使验证失败也会保留授权。")).toBeVisible();
    expect(screen.queryByText(/查看并确认/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "确认复验" })).not.toBeInTheDocument();
    expect(a.getConfirmation).not.toHaveBeenCalled();

    fireEvent.click(open);
    const review = within(await screen.findByRole("dialog"));
    expect(review.getByText(/复验尚未执行/)).toBeVisible();
    expect(review.getByText("高风险操作")).toBeVisible();
    expect(review.getByText("示例配置 · 第 2 代")).toBeVisible();
    expect(review.getByText("按实际推理用量计费")).toBeVisible();
    expect(review.getByText("本轮预算：1.25 积分")).toBeVisible();
    expect(review.getByText("即使验证失败也会保留授权。")).toBeVisible();
    expect(review.getByRole("button", { name: "确认复验" })).toHaveTextContent("确认复验");
    fireEvent.click(review.getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(a.confirm).not.toHaveBeenCalled();
    expect(a.deny).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "查看复验" }));
    const second = within(await screen.findByRole("dialog"));
    expect(a.getConfirmation).toHaveBeenCalledTimes(2);
    expect(a.confirm).not.toHaveBeenCalled();
    fireEvent.click(second.getByRole("button", { name: "确认复验" }));
    await screen.findByText("已提交");
    expect(a.confirm).toHaveBeenCalledExactlyOnceWith(id, {
      nonce: "fresh-nonce",
      previewHash: d.previewHash,
    });
    expect(screen.getByText("已受理复验，尚未确认恢复。")).toBeVisible();
    expect(screen.queryByText(/本会话输入「确认」/)).not.toBeInTheDocument();
  });

  it("drops the open reverify dialog and its reply hint when the identity changes", async () => {
    const { a } = reverifyActions();
    const r = render(view(a));
    fireEvent.click(await screen.findByRole("button", { name: "查看复验" }));
    await screen.findByRole("button", { name: "确认复验" });
    const next = actions();
    next.identityKey = "replacement-identity";
    r.rerender(view(next));
    await screen.findByRole("button", { name: "查看并确认" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByText(/本会话输入「确认」/)).not.toBeInTheDocument();
    expect(a.confirm).not.toHaveBeenCalled();
    expect(next.confirm).not.toHaveBeenCalled();
  });

  it("blocks an expired challenge even if the background tab's timer has not fired", async () => {
    const { a, d } = reverifyActions();
    render(view(a));
    fireEvent.click(await screen.findByRole("button", { name: "查看复验" }));
    const review = within(await screen.findByRole("dialog"));
    const confirm = review.getByRole("button", { name: "确认复验" });
    const clock = vi.spyOn(Date, "now").mockReturnValue(d.expiresAt);
    try {
      fireEvent.click(confirm);
      expect(confirm).toBeDisabled();
      expect(review.getByText(/本次确认已过期/)).toBeVisible();
      expect(review.queryByText(/本会话输入「确认」/)).not.toBeInTheDocument();
      expect(a.confirm).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it.each(["challenge", "confirm"])("distinguishes a 403 during %s without resubmission", async (step) => {
    const { a } = reverifyActions();
    const denied = Object.assign(new Error("forbidden"), {
      status: 403, code: "BROWSER_CONFIRMATION_REQUIRED",
    });
    if (step === "challenge") vi.mocked(a.getConfirmation).mockRejectedValueOnce(denied);
    else vi.mocked(a.confirm).mockRejectedValueOnce(denied);
    render(view(a));
    fireEvent.click(await screen.findByRole("button", { name: "查看复验" }));
    if (step === "confirm") {
      const review = within(await screen.findByRole("dialog"));
      fireEvent.click(review.getByRole("button", { name: "确认复验" }));
    }
    await waitFor(() => expect(a.getDetail).toHaveBeenCalledTimes(2));
    const alert = screen.getByRole("alert");
    expect(alert).toBeVisible();
    expect(alert).toHaveTextContent(/浏览器.*本人账号.*此会话/);
    if (step === "challenge") {
      expect(alert).toHaveTextContent("复验未提交");
      expect(a.confirm).not.toHaveBeenCalled();
    } else {
      expect(alert).not.toHaveTextContent("未提交");
      expect(alert).toHaveTextContent("请勿重复执行");
      expect(a.confirm).toHaveBeenCalledTimes(1);
    }
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByText(/本会话输入「确认」/)).not.toBeInTheDocument();
    expect(a.getConfirmation).toHaveBeenCalledTimes(1);
  });
});

it('checks unknown receipts without submitting the business operation again', async () => {
  const a = actions()
  const unknown = { ...detail(), state: 'unknown' as const, preview: null, result: { summary: '等待核对', completion: 'accepted' as const } }
  a.getDetail = vi.fn(async () => unknown)
  a.reconcile = vi.fn().mockResolvedValueOnce(unknown).mockResolvedValueOnce({ ...unknown, state: 'succeeded', result: { summary: '已核对完成', completion: 'done' } })
  render(view(a))
  fireEvent.click(await screen.findByRole('button', { name: '核对结果' }))
  await waitFor(() => expect(a.reconcile).toHaveBeenCalledTimes(1))
  expect(screen.getByText('结果待核对')).toBeInTheDocument()
  await waitFor(() => expect(screen.getByRole('button', { name: '核对结果' })).toBeEnabled())
  fireEvent.click(screen.getByRole('button', { name: '核对结果' }))
  await screen.findByText('已核对完成')
  expect(a.reconcile).toHaveBeenCalledTimes(2)
  expect(a.getConfirmation).not.toHaveBeenCalled()
  expect(a.confirm).not.toHaveBeenCalled()
  expect(a.deny).not.toHaveBeenCalled()
})
it.each([true, false])('receipt controls remain unavailable when readOnly=%s or no adapter exists', async readOnly => {
  const a = actions()
  a.getDetail = vi.fn(async () => ({ ...detail(), state: 'unknown' as const, preview: null }))
  if (readOnly) a.reconcile = vi.fn()
  render(view(a, code, { readOnly }))
  await screen.findByText(readOnly ? '只读记录' : '结果待核对')
  expect(screen.queryByRole('button', { name: '核对结果' })).not.toBeInTheDocument()
})
it('a receipt arriving after an identity change cannot update the replacement card', async () => {
  const a = actions()
  a.getDetail = vi.fn(async () => ({ ...detail(), state: 'unknown' as const, preview: null }))
  let release!: (value: SystemActionSummary) => void
  const pending = new Promise<SystemActionSummary>(resolve => { release = resolve })
  a.reconcile = vi.fn(async () => pending)
  const r = render(view(a))
  fireEvent.click(await screen.findByRole('button', { name: '核对结果' }))
  expect(screen.getByRole('button', { name: '核对结果' })).toBeDisabled()
  a.identityKey = 'different-receipt-owner'
  r.rerender(view(a))
  await act(async () => { release({ ...detail(), state: 'succeeded', result: { summary: '旧身份回执不应显示', completion: 'done' } }); await pending })
  expect(screen.queryByText('旧身份回执不应显示')).not.toBeInTheDocument()
})

describe("risk tier visual presentation and direct-applied receipt cards", () => {
  it("highlights high-risk / destructive actions with warning badge, secondary reminder, and danger confirm label", async () => {
    const a = actions();
    const highDetail: SystemActionDetail = {
      ...detail(),
      operationId: "sessions.delete",
      title: "删除会话",
      preview: {
        ...detail().preview!,
        title: "删除会话",
        description: "将永久删除该会话及其记录",
        consequences: ["删除后无法恢复历史消息"],
        destructive: true,
        riskTier: "high",
      },
    };
    a.getDetail = vi.fn(async () => highDetail);
    a.getConfirmation = vi.fn(async () => ({
      detail: highDetail,
      nonce: "browser-only-confirmation-nonce",
    }));
    a.confirm = vi.fn(async (): Promise<SystemActionSummary> => ({
      ...highDetail,
      state: "succeeded",
      result: { summary: "已删除会话", completion: "done", effectReference: "session:s1" },
    }));

    render(view(a));
    await screen.findByText("高风险操作");
    expect(screen.getByText("高风险操作提醒")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "查看并确认" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("高风险操作")).toBeVisible();
    expect(within(dialog).getByText(/再次确认/)).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: "确认执行高风险操作" }));
    await screen.findByText("已删除会话");
    expect(screen.getByText("已生效")).toBeVisible();
    expect(a.confirm).toHaveBeenCalledTimes(1);
  });

  it("treats destructive=true without explicit riskTier as high risk", async () => {
    const a = actions();
    const legacyDestructive: SystemActionDetail = {
      ...detail(),
      preview: { ...detail().preview!, destructive: true },
    };
    a.getDetail = vi.fn(async () => legacyDestructive);
    render(view(a));
    await screen.findByText("高风险操作");
  });

  it("shows medium confirmation badge by default and low badge when riskTier=low", async () => {
    const a = actions();
    const r = render(view(a));
    await screen.findByText("需确认");

    const b = actions();
    b.identityKey = "low-tier-identity";
    b.getDetail = vi.fn(async (): Promise<SystemActionDetail> => ({
      ...detail(),
      preview: { ...detail().preview!, riskTier: "low", destructive: false },
    }));
    r.rerender(view(b));
    await screen.findByText("低风险");
  });

  it("renders direct-applied low-risk receipt as a compact card with structured change diff", async () => {
    const a = actions();
    a.getDetail = vi.fn(async (): Promise<SystemActionDetail> => ({
      ...detail(),
      operationId: "projects.update",
      title: "修改项目信息",
      state: "succeeded",
      preview: null,
      result: {
        summary: "已更新项目「test」：已归档、已取消置顶。",
        completion: "done",
        effectReference: "project:p1",
        changes: [
          { label: "项目名称", after: "test" },
          { label: "归档", before: "否", after: "是" },
          { label: "置顶", before: "是", after: "否" },
        ],
      },
    }));
    render(view(a));
    await screen.findByText("已更新项目「test」：已归档、已取消置顶。");
    expect(screen.getByText("修改项目信息")).toBeVisible();
    expect(screen.getByText("已生效")).toBeVisible();
    expect(screen.getByLabelText("变更明细")).toBeVisible();
    expect(screen.getByText("test")).toBeVisible();
    expect(screen.getByText("归档")).toBeVisible();
    expect(screen.queryByRole("button", { name: "查看并确认" })).not.toBeInTheDocument();
  });

  it("hides opaque UUID/session scope IDs on the outer card while keeping human-readable scopes and modal review", async () => {
    const a = actions();
    const uuidScope = "9f7d6e5c-1234-4abc-9def-0123456789ab";
    const uuidDetail: SystemActionDetail = {
      ...detail(),
      preview: {
        ...detail().preview!,
        scope: uuidScope,
      },
    };
    a.getDetail = vi.fn(async () => uuidDetail);
    a.getConfirmation = vi.fn(async () => ({
      detail: uuidDetail,
      nonce: "browser-only-confirmation-nonce",
    }));

    const r = render(view(a));
    await screen.findByText("更改通知");
    expect(screen.queryByText(uuidScope)).not.toBeInTheDocument();
    expect(screen.queryByText("影响范围")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "查看并确认" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("影响范围")).toBeVisible();
    expect(within(dialog).getByText(uuidScope)).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));

    const b = actions();
    b.identityKey = "readable-scope-identity";
    r.rerender(view(b));
    await screen.findByText("当前账号");
    expect(screen.getByText("影响范围")).toBeVisible();
  });

  it("renders paired single-column compact diff with strikethrough before and bold after", async () => {
    const a = actions();
    a.getDetail = vi.fn(async (): Promise<SystemActionDetail> => ({
      ...detail(),
      preview: {
        ...detail().preview!,
        before: [
          { label: "项目名称", value: "Demo" },
          { label: "邮件通知", value: "开启" },
          { label: "旧字段", value: "仅旧值" },
        ],
        after: [
          { label: "项目名称", value: "Demo" },
          { label: "邮件通知", value: "关闭" },
          { label: "新字段", value: "仅新值" },
        ],
      },
    }));

    render(view(a));
    const diffList = await screen.findByLabelText("变更明细");
    expect(within(diffList).getByText("项目名称")).toBeVisible();
    expect(within(diffList).getByText("Demo")).toBeVisible();
    const beforeVal = within(diffList).getByText("开启");
    const afterVal = within(diffList).getByText("关闭");
    expect(beforeVal).toHaveClass("line-through");
    expect(afterVal).toHaveClass("font-medium");
    expect(within(diffList).getByText("仅旧值")).toBeVisible();
    expect(within(diffList).getByText("仅新值")).toBeVisible();
    expect(screen.queryByRole("region", { name: "当前值" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "将更改为" })).not.toBeInTheDocument();
  });

  it("renders denied and expired actions as compact terminal status strips instead of full form frames", async () => {
    const a = actions();
    a.getDetail = vi.fn(async (): Promise<SystemActionDetail> => ({
      ...detail(),
      state: "denied",
      preview: null,
    }));
    const { container, rerender } = render(view(a));
    await screen.findByText("已忽略");
    expect(container.querySelector('[data-iui="system-action-denied"]')).not.toBeNull();
    expect(container.querySelector('[data-iui="form"]')).toBeNull();
    expect(screen.getByText("已忽略此操作，未作任何更改。")).toBeVisible();
    expect(screen.queryByRole("button", { name: "刷新状态" })).not.toBeInTheDocument();

    const b = actions();
    b.identityKey = "expired-strip-identity";
    b.getDetail = vi.fn(async (): Promise<SystemActionDetail> => ({
      ...detail(),
      state: "expired",
      preview: null,
    }));
    rerender(view(b));
    await screen.findByText("已过期");
    expect(container.querySelector('[data-iui="system-action-expired"]')).not.toBeNull();
    expect(container.querySelector('[data-iui="form"]')).toBeNull();
    expect(screen.getByText("确认窗口已过期，如需执行请重新发起。")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" }));
    await waitFor(() => expect(b.getDetail).toHaveBeenCalledTimes(2));
  });

  it("deduplicates do-not-resubmit warnings in unknown state even after reconcile failure", async () => {
    const a = actions();
    a.getDetail = vi.fn(async (): Promise<SystemActionDetail> => ({
      ...detail(),
      state: "unknown",
      preview: null,
      result: { summary: "等待外部响应", completion: "accepted" },
    }));
    a.reconcile = vi.fn(async () => {
      throw new Error("network timeout");
    });

    render(view(a));
    await screen.findByText("结果待核对");
    expect(screen.getAllByText(/重复执行/)).toHaveLength(1);
    expect(screen.getByText("等待外部响应")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "核对结果" }));
    await waitFor(() => expect(a.reconcile).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole("button", { name: "核对结果" })).toBeEnabled());
    expect(screen.getAllByText(/重复执行/)).toHaveLength(1);
    expect(screen.getByRole("button", { name: "刷新状态" })).toBeVisible();
  });

  it("keeps the error alert visible after background refresh when opening confirmation fails (e.g. 403 first-party origin)", async () => {
    const a = actions();
    // A call count only proves the request started. Distinguish each rendered response.
    let title = "更改通知";
    a.getDetail = vi.fn(async () => ({ ...detail(), title }));
    a.getConfirmation = vi.fn(async () => {
      throw Object.assign(new Error("forbidden"), { code: "BROWSER_CONFIRMATION_REQUIRED" });
    });

    render(view(a));
    await screen.findByText(title);
    title = "更改通知（后台刷新）";
    fireEvent.click(screen.getByRole("button", { name: "查看并确认" }));

    await screen.findByText(title);
    expect(a.getConfirmation).toHaveBeenCalledTimes(1);
    expect(a.getDetail).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "请在官方网页登录本人账号后重新确认（当前访问地址或登录状态未通过校验）。",
    );
    expect(screen.getByRole("button", { name: "刷新状态" })).toBeVisible();

    // Explicit user refresh clears the stale error alert.
    title = "更改通知（手动刷新）";
    fireEvent.click(screen.getByRole("button", { name: "刷新状态" }));
    await screen.findByText(title);
    expect(a.getDetail).toHaveBeenCalledTimes(3);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(a.confirm).not.toHaveBeenCalled();
  });

  it("keeps confirm failure alert while still prepared, but clears it when refreshed state transitions to succeeded", async () => {
    const a = actions();
    let refreshedState: SystemActionDetail = detail();
    a.getDetail = vi.fn(async () => refreshedState);
    a.confirm = vi.fn(async () => {
      throw new Error("network error");
    });

    render(view(a));
    await screen.findByText("更改通知");
    fireEvent.click(screen.getByRole("button", { name: "查看并确认" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "确认执行" }));

    await waitFor(() => expect(a.getDetail).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("alert")).toHaveTextContent("结果尚未核实，请刷新状态，勿重复执行。");

    // If a subsequent background refresh observes terminal succeeded state, clear the error and render receipt.
    refreshedState = {
      ...detail(),
      state: "succeeded",
      preview: null,
      result: { summary: "已关闭邮件通知", completion: "done" },
    };
    fireEvent.click(screen.getByRole("button", { name: "查看并确认" }));
    const dialog2 = await screen.findByRole("dialog");
    fireEvent.click(within(dialog2).getByRole("button", { name: "确认执行" }));
    await screen.findByText("已关闭邮件通知");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows single-card text reply hint when only one card is mounted, and switches to multi-card guidance when multiple cards coexist", async () => {
    const id2 = "c5be0795-e604-45ee-bd8b-a519324b5cf5";
    const code2 = JSON.stringify({ type: "system_action", proposalId: id2 });
    const a = actions();
    a.getDetail = vi.fn(async (pid: string): Promise<SystemActionDetail> => ({
      ...detail(),
      id: pid,
      title: pid === id ? "操作一" : "操作二",
      replySessionId: "web-test",
      replyAgentId: "main",
    }));

    const r = render(
      <ToolCardActionsContext.Provider value={{ systemActions: a }}>
        <IuiBlock code={code} />
      </ToolCardActionsContext.Provider>,
    );
    await screen.findByText("操作一");
    expect(screen.getByText(/也可在本会话输入「确认」或「帮我确认」/)).toBeVisible();
    expect(screen.queryByText(/当前有多项待确认操作/)).not.toBeInTheDocument();

    r.rerender(
      <ToolCardActionsContext.Provider value={{ systemActions: a }}>
        <IuiBlock code={code} />
        <IuiBlock code={code2} />
      </ToolCardActionsContext.Provider>,
    );
    await screen.findByText("操作二");
    expect(screen.queryByText(/也可在本会话输入「确认」或「帮我确认」/)).not.toBeInTheDocument();
    expect(screen.getAllByText("当前有多项待确认操作，请点击卡片按钮逐项确认")).toHaveLength(2);
  });

  it.each([true, false])("keeps high risk consistent across card, reply and confirmation (destructive=%s)", async (destructive) => {
    const a = actions();
    const highDetail: SystemActionDetail & { riskTier?: "high" } = {
      ...detail(),
      ...(!destructive && { riskTier: "high" as const }),
      operationId: "sessions.delete",
      title: "删除会话",
      replySessionId: "web-test",
      replyAgentId: "main",
      preview: {
        ...detail().preview!,
        title: "删除会话",
        scope: "当前会话",
        before: [
          { label: "会话状态", value: "活跃" },
          { label: "历史消息", value: "120 条" },
        ],
        after: [
          { label: "会话状态", value: "永久删除" },
          { label: "历史消息", value: "清空" },
        ],
        consequences: ["删除后无法恢复"],
        destructive,
        riskTier: destructive ? "high" : "low",
      },
    };
    a.getDetail = vi.fn(async () => highDetail);
    a.getConfirmation = vi.fn(async () => ({
      detail: highDetail,
      nonce: "high-risk-nonce",
    }));
    a.confirm = vi.fn(async (): Promise<SystemActionSummary> => {
      const { preview: _p, previewHash: _h, replySessionId: _s, replyAgentId: _a, ...summary } = highDetail;
      return {
        ...summary,
        state: "succeeded",
        result: { summary: "已删除会话", completion: "done" },
      };
    });

    const rows = [
      { role: "assistant", text: `请确认\n\`\`\`ui\n${code}\n\`\`\`` },
    ];
    let hook!: ReturnType<typeof useSystemActionReply>;
    function ReplyHarness() {
      hook = useSystemActionReply("web-test", "main", rows, "确认", true);
      return <>{hook.banner}</>;
    }

    render(
      <ToolCardActionsContext.Provider value={{ systemActions: a }}>
        <IuiBlock code={code} />
        <ReplyHarness />
      </ToolCardActionsContext.Provider>,
    );
    await screen.findByRole("button", { name: "查看并确认" });

    act(() => {
      hook.onInput({ isTrusted: true } as InputEvent, "确认");
    });
    expect(hook.armed).toBe(true);
    expect(hook.high).toBe(true);
    const summaryList = screen.getByLabelText("关键变更摘要");
    expect(within(summaryList).getByText("活跃")).toBeVisible();
    expect(within(summaryList).getByText("永久删除")).toBeVisible();
    expect(screen.queryByText("低风险")).not.toBeInTheDocument();
    expect(screen.getByText("高风险操作提醒")).toBeVisible();
    if (destructive) expect(screen.getByText("破坏性操作")).toBeVisible();
    else expect(screen.getAllByText("高风险操作")).toHaveLength(2);

    const notify = vi.fn(() => true);
    let firstPromise!: Promise<boolean>;
    act(() => {
      firstPromise = hook.send(true, notify, "确认");
    });
    // High-risk text reply must open confirmation modal instead of executing immediately.
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("高风险操作提醒")).toBeVisible();
    expect(within(dialog).getByRole("button", { name: "确认执行高风险操作" })).toBeEnabled();
    expect(a.confirm).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();

    // Cancelling the high-risk modal aborts without execution.
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(await firstPromise).toBe(false);
    expect(a.confirm).not.toHaveBeenCalled();

    // Re-triggering and clicking the danger confirm button executes once and notifies agent.
    let secondPromise!: Promise<boolean>;
    act(() => {
      secondPromise = hook.send(true, notify, "确认");
    });
    const dialog2 = await screen.findByRole("dialog");
    fireEvent.click(within(dialog2).getByRole("button", { name: "确认执行高风险操作" }));
    expect(await secondPromise).toBe(true);
    expect(a.confirm).toHaveBeenCalledExactlyOnceWith(id, {
      nonce: "high-risk-nonce",
      previewHash: highDetail.previewHash,
    });
    expect(notify).toHaveBeenCalledExactlyOnceWith(id, "web-test");
  });
});
