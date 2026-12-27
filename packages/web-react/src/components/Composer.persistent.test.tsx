import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { Composer } from "./Composer";
import { PersistentTurnControl } from "./composer/PersistentTurnControl";
import { usePersistentControl } from "./composer/persistentTurn";
import { ToastProvider } from "./ui";

afterEach(() => { cleanup(); localStorage.clear(); });

function submit(text: string) {
  fireEvent.change(screen.getByLabelText("消息输入框"), { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
}

test("draft edits skip model context consumers; selection still follows the current model and owner", () => {
  const renders = vi.fn();
  function ModelSlot() {
    const control = usePersistentControl();
    renders();
    return <button type="button" onClick={() => control?.select(true)}>
      {control?.stale ? "stale" : control?.active ? "active" : "inactive"}
    </button>;
  }
  const modelSlot = <ModelSlot />;
  const ui = (key: string, model: string) => (
    <Composer draftKey={key} activeModelId={model} persistentAvailable modelSlot={modelSlot} onSend={vi.fn()} />
  );
  const { rerender } = render(ui("first", "a"));
  const input = screen.getByLabelText("消息输入框");
  renders.mockClear();
  for (let i = 1; i <= 12; i++) fireEvent.change(input, { target: { value: "字".repeat(i) } });
  expect(renders).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: "" } });
  fireEvent.click(screen.getByText("inactive"));
  expect(screen.getByText("active")).toBeVisible();
  rerender(ui("first", "b"));
  expect(screen.getByText("stale")).toBeVisible();
  rerender(ui("second", "b"));
  fireEvent.click(screen.getByText("inactive"));
  expect(screen.getByText("active")).toBeVisible();
});

test("persistent slash is one single-turn request without budget limits, not an account or session effort", async () => {
  const send = vi.fn(async () => true);
  render(<Composer persistentAvailable activeModelId="gpt-6.3-astra" modelSlot={<PersistentTurnControl />} onSend={send} />);
  fireEvent.click(screen.getByRole("button", { name: /∞ 持续模式/ }));
  expect(screen.queryByLabelText("最长用时")).not.toBeInTheDocument();
  expect(screen.queryByLabelText("Token 预算")).not.toBeInTheDocument();
  expect(screen.getByText("自动持续迭代，余额用完时自动停止，按实际用量结算，可随时停止。")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /∞ 持续模式/ }));
  submit("/persistent 验证后修复\n保留日志");
  await waitFor(() => expect(send).toHaveBeenCalledWith("验证后修复\n保留日志", undefined, undefined,
    undefined, undefined, true));
  await waitFor(() => expect(screen.getByLabelText("消息输入框")).toHaveValue(""));
  submit("正常追问");
  await waitFor(() => expect(send).toHaveBeenLastCalledWith("正常追问", undefined, undefined));
});

test("a bare command arms once; a declined send retains the request and the draft", async () => {
  const send = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  render(<ToastProvider><Composer persistentAvailable activeModelId="gpt-6.3-astra" onSend={send} /></ToastProvider>);
  submit("/persistent");
  expect(send).not.toHaveBeenCalled();
  submit("运行一次");
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(screen.getByLabelText("消息输入框")).toHaveValue("运行一次");
  await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).toBeEnabled());
  submit("运行一次");
  await waitFor(() => expect(screen.getByLabelText("消息输入框")).toHaveValue(""));
  expect(send).toHaveBeenNthCalledWith(2, "运行一次", undefined, undefined, undefined, undefined, true);
  submit("普通");
  await waitFor(() => expect(send).toHaveBeenLastCalledWith("普通", undefined, undefined));
});

test("unavailable persistent requests never fall through to regular inference", () => {
  const send = vi.fn();
  render(<ToastProvider><Composer activeModelId="gpt-6.2-sol" onSend={send} /></ToastProvider>);
  submit("/persistent 不要降档");
  expect(send).not.toHaveBeenCalled();
  expect(screen.getByLabelText("消息输入框")).toHaveValue("/persistent 不要降档");
});

test("model change and goal/plan requests cannot spend a pending persistent send", () => {
  const send = vi.fn();
  const ui = (model: string) => <ToastProvider><Composer activeModelId={model} persistentAvailable onSend={send} /></ToastProvider>;
  const { rerender } = render(ui("gpt-6.3-astra"));
  submit("/persistent");
  submit("/plan draft");
  submit("/goal 执行目标");
  expect(send).not.toHaveBeenCalled();
  rerender(ui("gpt-6.3-astra-1m"));
  submit("不要切到 1M");
  expect(send).not.toHaveBeenCalled();
  expect(screen.getByLabelText("消息输入框")).toHaveValue("不要切到 1M");
});
