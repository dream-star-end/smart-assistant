import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ProjectScopeSelect } from "./ProjectScopeSelect";

afterEach(cleanup);

test("work scope excludes chat-only projects without overwriting the caller's selection", async () => {
  const scope = {
    token: "chat",
    setToken: vi.fn(),
    selectOptions: [
      { value: "all", label: "全部" },
      { value: "none", label: "未分类" },
      { value: "chat", label: "仅聊天" },
      { value: "work", label: "工作项目" },
    ],
    workProjects: [{ id: "work" }],
    loading: false,
  };
  const { rerender } = render(<ProjectScopeSelect scope={scope} variant="work" />);
  const trigger = screen.getByRole("combobox", { name: "项目范围" });
  expect(trigger).toHaveTextContent("全部");
  expect(scope.setToken).not.toHaveBeenCalled();
  fireEvent.click(trigger);
  const work = await screen.findByRole("option", { name: "工作项目" });
  expect(screen.queryByRole("option", { name: "仅聊天" })).toBeNull();
  fireEvent.click(work);
  expect(scope.setToken).toHaveBeenCalledWith("work");

  rerender(<ProjectScopeSelect scope={{ ...scope, loading: true }} />);
  expect(trigger).toHaveTextContent("仅聊天");
  expect(trigger).toBeDisabled();
});
