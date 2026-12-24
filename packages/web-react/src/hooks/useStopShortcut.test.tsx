import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { useState } from "react";
import { SessionFindBar } from "../components/chat/messageRenderer/SessionFindBar";
import { useStopShortcut } from "./useStopShortcut";

afterEach(cleanup);
function Harness(props: { enabled: boolean; turnKey: string; onStop: () => void }) {
  return useStopShortcut({ ...props, getStopAction: () => props.onStop });
}

test("Esc requests confirmation; cancel keeps running and explicit confirm stops once", async () => {
  const onStop = vi.fn();
  render(<Harness enabled turnKey="s1:turn1" onStop={onStop} />);
  fireEvent.keyDown(window, { key: "Escape" });
  expect(await screen.findByRole("dialog", { name: "停止当前任务？" })).toBeInTheDocument();
  expect(onStop).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "继续运行" })).toHaveFocus();
  fireEvent.click(screen.getByRole("button", { name: "继续运行" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(onStop).not.toHaveBeenCalled();
  fireEvent.keyDown(window, { key: "Escape" });
  fireEvent.click(await screen.findByRole("button", { name: "停止任务" }));
  await waitFor(() => expect(onStop).toHaveBeenCalledTimes(1));
});

test.each([{ enabled: false, turnKey: "s1:turn1" }, { enabled: true, turnKey: "s1:turn2" }, { enabled: true, turnKey: "s2:turn1" }])(
  "a stale confirmation cannot stop a completed, replacement, or other session turn: %j", async (next) => {
    const onStop = vi.fn();
    const { rerender } = render(<Harness enabled turnKey="s1:turn1" onStop={onStop} />);
    fireEvent.keyDown(window, { key: "Escape" });
    await screen.findByRole("dialog");
    rerender(<Harness {...next} onStop={onStop} />);
    fireEvent.click(screen.getByRole("button", { name: "停止任务" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onStop).not.toHaveBeenCalled();
  },
);

test("A5: 流式输出期间 SessionFindBar 打开时，全局按 Esc 优先关闭查找栏，二次按 Esc 才弹出停止确认", async () => {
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

  // 第 2 次按 Esc：查找栏已关，正常弹出停止确认框
  fireEvent.keyDown(window, { key: "Escape" });
  expect(await screen.findByRole("dialog", { name: "停止当前任务？" })).toBeInTheDocument();
});
