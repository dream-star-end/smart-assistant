import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createMemoryAuthSession } from "../../lib/authSession";
import { taskboardApi, type Project } from "../../lib/taskboard";
import { ToastProvider } from "../ui";
import { ProjectSettings } from "./ProjectSettings";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const project: Project = {
  id: "11111111-1111-4111-8111-111111111111",
  key: "TEST",
  name: "V5",
  description: null,
  workspace: null,
  workspaceSpec: { kind: "isolated" },
  labels: [],
  archivedAt: null,
  createdAt: 1,
  updatedAt: 1,
};

describe("ProjectSettings workspaceSpec", () => {
  test("edit mode shows default/isolated/container_path and safety copy", () => {
    vi.spyOn(taskboardApi, "listProjects").mockResolvedValue([]);
    vi.spyOn(taskboardApi, "listProjectMemories").mockResolvedValue({
      projectId: project.id,
      official: [],
      candidates: [],
    });
    vi.spyOn(taskboardApi, "getProjectContext").mockResolvedValue({
      version: 1,
      workspaceSpec: { kind: "isolated" },
      replay: "audit_only_not_bit_identical",
    });
    const auth = createMemoryAuthSession(() => {}, "tok");
    render(
      <ToastProvider>
        <ProjectSettings
          auth={auth}
          current={project}
          onCreate={async () => null}
          onPatch={async () => null}
          onArchive={async () => false}
          onUnarchive={async () => false}
        />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByTestId("project-edit-open"));
    expect(screen.getByTestId("project-workspace-spec")).toBeTruthy();
    expect(screen.getByTestId("project-workspace-default")).toBeTruthy();
    expect(screen.getByTestId("project-workspace-isolated")).toBeTruthy();
    expect(screen.getByTestId("project-workspace-container_path")).toBeTruthy();
    // 审计 T-14:安全约束改成用户能读懂的说法,不再泄漏 cwd / 环境变量名。
    expect(screen.getByText(/须位于 workspace\/ 或 repos\/ 之下/)).toBeTruthy();
    expect(screen.queryByText(/OPENCLAUDE_DEFAULT_WORKSPACE|cwd/)).toBeNull();
    fireEvent.click(screen.getByTestId("project-workspace-container_path"));
    expect(screen.getByTestId("project-workspace-path")).toBeTruthy();
  });
});


test("P1-1: simplified personal create collapses templates into 高级设置, helper is optional, explicit customization still requires helper", async () => {
  const auth = createMemoryAuthSession(() => {}, "tok");
  const create = vi.fn(async (_input: unknown) => null);
  render(
    <ToastProvider>
      <ProjectSettings
        auth={auth}
        agents={[{ id: "installed", name: "已装助手" }]}
        current={null}
        mode="create"
        onCreate={create}
        onPatch={async () => null}
        onArchive={async () => false}
        onUnarchive={async () => false}
      />
    </ToastProvider>,
  );

  // 4 条工程流水线模板默认折叠在「高级设置」中
  const advanced = screen.getByTestId("project-create-advanced") as HTMLDetailsElement;
  expect(advanced.open).toBe(false);
  expect(screen.getByText(/··· → 高级设置 → 模板库/)).toBeInTheDocument();

  // 默认执行助手可选：不选助手时直接创建轻量项目（templateIds: []，绝不隐式推断助手）
  fireEvent.change(screen.getByTestId("project-key"), { target: { value: "LITE" } });
  fireEvent.change(screen.getByTestId("project-name"), { target: { value: "个人项目" } });
  expect(screen.getByTestId("builtin-execution-agent")).toHaveValue("");
  expect(screen.getByTestId("project-create-submit")).not.toBeDisabled();
  fireEvent.click(screen.getByTestId("project-create-submit"));
  await vi.waitFor(() =>
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ key: "LITE", templateIds: [] })),
  );
  expect(create.mock.calls[0]?.[0]).not.toHaveProperty("executionAgentId");

  // 显式选择执行助手后，自动种入默认模板
  create.mockClear();
  fireEvent.change(screen.getByTestId("project-key"), { target: { value: "BIND" } });
  fireEvent.change(screen.getByTestId("project-name"), { target: { value: "明确助手" } });
  fireEvent.change(screen.getByTestId("builtin-execution-agent"), { target: { value: "installed" } });
  fireEvent.click(screen.getByTestId("project-create-submit"));
  await vi.waitFor(() =>
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ key: "BIND", executionAgentId: "installed", templateIds: undefined }),
    ),
  );

  // 在高级设置里取消全部内置模板后，不再显示执行助手选择且发送 templateIds: []
  create.mockClear();
  for (const id of ["bug", "feature", "spike", "chore"]) {
    fireEvent.click(screen.getByTestId(`project-template-builtin:${id}`));
  }
  expect(screen.queryByTestId("builtin-execution-agent")).toBeNull();
  fireEvent.click(screen.getByTestId("project-create-submit"));
  await vi.waitFor(() =>
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ templateIds: [] })),
  );
  expect(create.mock.calls[0]?.[0]).not.toHaveProperty("executionAgentId");
});
