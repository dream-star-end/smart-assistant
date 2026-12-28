import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import type { ChatMessage } from "../../lib/chat/model";
import { ErrorBanner } from "../ErrorBanner";
import { AgentGroupCard } from "./AgentGroupCard";
import { AssistantCard } from "./cards";
import { buildMainlineContextPrefix } from "./QuickAskWindow";
import { formatRetryActivityDisplay } from "./TurnActivity";
import { TurnStatusCard } from "./TurnErrorNotice";

afterEach(cleanup);

const raw = "连接异常 TypeError: fetch failed at /home/agent/worker.ts:51:4";
const failed: ChatMessage = {
  id: "failed", role: "assistant", ts: 1, text: "", _errorCode: "AUTH_ERROR",
  _errorCardSnapshot: { disposition: "card", tone: "red", title: "AUTH_ERROR", message: raw },
  _recoverySkippedNotice: "自动恢复失败：ECONNRESET",
};

test.each(["实时", "历史"])("%s：旧快照和自动恢复诊断不进入正文，认证失败与定位码仍保留", (mode) => {
  render(mode === "实时"
    ? <AssistantCard msg={failed} ctx={{ isLast: true, sending: false, inActiveTurn: true }} cb={{}} />
    : <TurnStatusCard msg={{ ...failed, _turnStatusRecord: true }} currentTurn={false} cb={{}} />);
  const card = screen.getByRole(mode === "实时" ? "alert" : "status");
  expect(card).toHaveAttribute("data-notice-tone", "failed");
  expect(card).toHaveTextContent("模型服务认证未通过");
  expect(card).toHaveTextContent("未能自动继续");
  expect(card).not.toHaveTextContent(/TypeError|ECONNRESET|worker\.ts/);
  const details = screen.getByTestId("error-tech-details");
  expect(details).not.toBeVisible();
  expect(details).toHaveTextContent("AUTH_ERROR");
  expect(failed._errorCardSnapshot).toMatchObject({ title: "AUTH_ERROR", message: raw });
});

test("发送失败仅显示可操作文案，重发与追踪号保持可用", () => {
  const retry = vi.fn();
  render(<ErrorBanner error={{ message: raw, retryText: "继续", requestId: "trace-1" }}
    onRetry={retry} onDismiss={vi.fn()} />);
  expect(screen.getByRole("alert")).not.toHaveTextContent(raw);
  expect(screen.getByText(/trace-1/)).not.toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "重新发送" }));
  expect(retry).toHaveBeenCalledTimes(1);
});

test("快问摘要过滤失败的原始诊断和重试中间态，不清洗实际回答", () => {
  const summary = (msg: ChatMessage) => buildMainlineContextPrefix({ messages: [msg] });
  expect(summary({ ...failed, text: raw })).toContain("认证状态异常");
  expect(summary({ ...failed, text: raw })).not.toMatch(/AUTH_ERROR|worker\.ts|TypeError/);
  expect(summary({ ...failed, _errorCardSnapshot: undefined, _errorHeldForRecovery: true })).not.toContain("认证状态异常");
  expect(summary({ role: "assistant", id: "reply", ts: 2, text: raw })).toContain(raw);
  const callbackId = "lsc-test-callback";
  const callback = buildMainlineContextPrefix({ messages: [
    { role: "user", id: "u1", ts: 1, text: "检查资料" },
    { role: "user", id: callbackId, ts: 2, text: "lease internal" },
    { role: "assistant", id: "a3", ts: 3, text: raw, _clientMessageId: callbackId, _errorCode: "DISPATCH_LOST" },
  ] });
  expect(callback).toContain("检查资料");
  expect(callback).not.toMatch(/lease|最近进展/);
  expect(formatRetryActivityDisplay({ retryStatus: {
    state: "scheduled", attempt: 2, maxAttempts: 3, message: raw, actions: [],
  } })).toMatchObject({ primary: "等待自动重试", progress: { attempt: 2, maxAttempts: 3 } });
});

test("失败委派的收起和展开态均不展示进程异常，成功的技术回答保留", () => {
  const msg: ChatMessage = {
    id: "task", role: "agent-group", text: "排查问题", ts: 1, _completed: true, _resultPreview: raw,
  };
  const { rerender } = render(<AgentGroupCard msg={{ ...msg, _isError: true }} />);
  expect(screen.getByText("子任务执行未完成。")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: /排查问题/ }));
  expect(document.body).not.toHaveTextContent(raw);
  rerender(<AgentGroupCard msg={msg} />);
  expect(document.body).toHaveTextContent(raw);
});
