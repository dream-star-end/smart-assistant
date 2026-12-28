import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { useState } from "react";
import { SessionFindBar } from "../components/chat/messageRenderer/SessionFindBar";
import { ToastProvider } from "../components/ui/Toast";
import { useStopShortcut } from "./useStopShortcut";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
function Harness(props: { enabled: boolean; turnKey: string; onStop: () => void }) {
  return useStopShortcut({ ...props, getStopAction: () => props.onStop });
}

test("Esc requests confirmation; cancel keeps running and explicit confirm stops once", () => {
  vi.useFakeTimers();
  const onStop = vi.fn();
  render(<ToastProvider><Harness enabled turnKey="s1:turn1" onStop={onStop} /></ToastProvider>);
  const esc = () => fireEvent.keyDown(window, { key: "Escape" });
  esc();
  expect(screen.getByText("再按一次 Esc 停止生成")).toBeVisible();
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.keyDown(window, { key: "Escape", repeat: true });
  act(() => vi.advanceTimersByTime(2200));
  expect(screen.queryByText("再按一次 Esc 停止生成")).toBeNull();
  esc();
  expect(onStop).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(1900));
  esc();
  expect(onStop).toHaveBeenCalledTimes(1);
});

test.each([{ enabled: false, turnKey: "s1:turn1" }, { enabled: true, turnKey: "s1:turn2" }, { enabled: true, turnKey: "s2:turn1" }])(
  "a stale confirmation cannot stop a completed, replacement, or other session turn: %j", (next) => {
    const onStop = vi.fn();
    const { rerender } = render(<Harness enabled turnKey="s1:turn1" onStop={onStop} />);
    fireEvent.keyDown(window, { key: "Escape" });
    rerender(<Harness {...next} onStop={onStop} />);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onStop).not.toHaveBeenCalled();
  },
);

test("A5: 流式输出期间 SessionFindBar 打开时，全局按 Esc 优先关闭查找栏，关闭后需重新双击 Esc 才停止", async () => {
  const onStop = vi.fn();
  function CombinedHarness() {
    const [findOpen, setFindOpen] = useState(true);
    const dialog = useStopShortcut({ enabled: true, turnKey: "s1:turn1", getStopAction: () => onStop });
    return (
      <>
        {dialog}
        {findOpen ? (
          <SessionFindBar
            find={{ onClose: () => setFindOpen(false) }}
            findQuery=""
            setFindQuery={() => {}}
            findRole="all"
            setFindRole={() => {}}
            findCurrent={0}
            matchCount={0}
            sending
            hasOlderHistory={false}
            archive={null}
            archiveQueued={false}
            onSearchOlder={() => {}}
            goFind={() => {}}
          />
        ) : null}
        <div data-testid="message-body" tabIndex={0}>流式正文</div>
      </>
    );
  }

  render(<CombinedHarness />);
  // 将焦点移出查找栏到正文区域
  screen.getByTestId("message-body").focus();
  expect(screen.getByRole("textbox", { name: "在会话中查找" })).toBeInTheDocument();

  // 第 1 次按 Esc：关闭查找栏，不弹出「停止当前任务？」确认框
  fireEvent.keyDown(window, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("textbox", { name: "在会话中查找" })).toBeNull());
  expect(screen.queryByRole("dialog", { name: "停止当前任务？" })).toBeNull();
  expect(onStop).not.toHaveBeenCalled();

  // 查找栏已关，重新计数
  fireEvent.keyDown(window, { key: "Escape" });
  expect(onStop).not.toHaveBeenCalled();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(onStop).toHaveBeenCalledTimes(1);
});
