import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ApiError } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import { PROJECT_KEY_RE, taskboardApi, taskboardErrorMessage, type Project } from "../../lib/taskboard";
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

function mockEditApis(workspaceSpec: Project["workspaceSpec"] = { kind: "isolated" }) {
  vi.spyOn(taskboardApi, "listProjects").mockResolvedValue([]);
  vi.spyOn(taskboardApi, "listProjectMemories").mockResolvedValue({
    projectId: project.id,
    official: [],
    candidates: [],
  });
  vi.spyOn(taskboardApi, "getProjectContext").mockResolvedValue({
    version: 1,
    workspaceSpec,
    replay: "audit_only_not_bit_identical",
  });
}

describe("ProjectSettings workspaceSpec & copy (P0-4 / P2-4)", () => {
  test("edit mode hides container_path option, uses product copy and expert terminology, and moves archive out of danger zone", async () => {
    mockEditApis({ kind: "isolated" });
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
    expect(screen.getByTestId("project-workspace-isolated")).toBeChecked();
    expect(screen.getByTestId("project-workspace-default")).toBeTruthy();
    expect(screen.queryByTestId("project-workspace-container_path")).toBeNull();
    expect(screen.queryByTestId("project-workspace-path")).toBeNull();
    expect(screen.getByText("项目独立空间")).toBeInTheDocument();
    expect(screen.getByText("与其他会话共用的工作区")).toBeInTheDocument();
    expect(screen.queryByText(/\/home\/agent|OPENCLAUDE_DEFAULT_WORKSPACE|指定容器内目录|agent 开工|预览 agent/)).toBeNull();

    // P2-4: 术语改为「专家」
    expect(screen.getByText(/专家开工时会带上这些项目信息/)).toBeInTheDocument();
    expect(screen.getByTestId("project-context-preview")).toHaveTextContent("预览专家将看到的项目信息");

    // P2-4: 归档移出红色危险区，确认框不再 danger
    expect(screen.queryByTestId("project-danger-zone")).toBeNull();
    const archiveSection = screen.getByTestId("project-archive-section");
    const archiveBtn = within(archiveSection).getByTestId("project-archive");
    expect(archiveBtn).toHaveTextContent("归档项目");
    fireEvent.click(archiveBtn);
    expect(await screen.findByText("归档「V5」？")).toBeInTheDocument();
    const confirmBtn = screen.getByRole("button", { name: "归档" });
    expect(confirmBtn.className).not.toMatch(/danger/);
  });

  test("legacy container_path project shows read-only 自定义目录 without exposing container path and allows switching to isolated", async () => {
    const legacySpec = { kind: "container_path" as const, path: "/home/agent/.openclaude/workspace/secret-repo" };
    mockEditApis(legacySpec);
    const patch = vi.fn(async (_id: string, _input: unknown) => project);
    const auth = createMemoryAuthSession(() => {}, "tok");
    render(
      <ToastProvider>
        <ProjectSettings
          auth={auth}
          current={{ ...project, workspaceSpec: legacySpec, workspace: legacySpec.path }}
          onCreate={async () => null}
          onPatch={patch}
          onArchive={async () => false}
          onUnarchive={async () => false}
        />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByTestId("project-edit-open"));
    expect(within(screen.getByTestId("project-workspace-spec")).getByText("自定义目录")).toBeInTheDocument();
    await waitFor(() =>
      expect(within(screen.getByTestId("project-context-panel")).getByText("自定义目录")).toBeInTheDocument(),
    );
    expect(screen.getByTestId("project-workspace-container_path")).toBeChecked();
    expect(screen.queryByTestId("project-workspace-path")).toBeNull();
    expect(screen.queryByText(/\/home\/agent|secret-repo/)).toBeNull();

    // 保持自定义目录保存时不覆写 workspaceSpec
    fireEvent.click(screen.getByTestId("project-edit-save"));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(patch.mock.calls[0]?.[1]).not.toHaveProperty("workspaceSpec");

    // 可改为项目独立空间
    patch.mockClear();
    fireEvent.click(screen.getByTestId("project-edit-open"));
    fireEvent.click(screen.getByTestId("project-workspace-isolated"));
    fireEvent.click(screen.getByTestId("project-edit-save"));
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith(
        project.id,
        expect.objectContaining({ workspaceSpec: { kind: "isolated" } }),
      ),
    );
  });

  test("create mode defaults to isolated, auto-generates key for Chinese name, and validates manual key inline", async () => {
    vi.spyOn(taskboardApi, "listProjects").mockResolvedValue([project]);
    const create = vi.fn(async () => null);
    const auth = createMemoryAuthSession(() => {}, "tok");
    render(
      <ToastProvider>
        <ProjectSettings
          auth={auth}
          current={null}
          mode="create"
          onCreate={create}
          onPatch={async () => null}
          onArchive={async () => false}
          onUnarchive={async () => false}
        />
      </ToastProvider>,
    );

    // 新建默认选「项目独立空间」，不提供容器路径选项
    expect(screen.getByTestId("project-workspace-isolated")).toBeChecked();
    expect(screen.queryByTestId("project-workspace-container_path")).toBeNull();

    // 只填中文项目名即可创建，自动生成合法标识
    fireEvent.change(screen.getByTestId("project-name"), { target: { value: "季度复盘" } });
    const preview = screen.getByTestId("project-key-preview").textContent ?? "";
    expect(PROJECT_KEY_RE.test(preview)).toBe(true);
    expect(screen.getByTestId("project-create-submit")).not.toBeDisabled();
    fireEvent.click(screen.getByTestId("project-create-submit"));
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          key: preview,
          name: "季度复盘",
          workspaceSpec: { kind: "isolated" },
        }),
      ),
    );

    // 点击「修改」展开高级设置，手填非法值给出行内提示并禁用创建；手填小写自动转大写
    const advanced = screen.getByTestId("project-create-advanced") as HTMLDetailsElement;
    expect(advanced.open).toBe(false);
    fireEvent.click(screen.getByTestId("project-key-edit"));
    expect(advanced.open).toBe(true);

    const keyInput = screen.getByTestId("project-key") as HTMLInputElement;
    fireEvent.change(keyInput, { target: { value: "123" } });
    expect(screen.getAllByText(/需要以英文字母开头/).length).toBeGreaterThan(0);
    expect(screen.getByTestId("project-create-submit")).toBeDisabled();

    fireEvent.change(keyInput, { target: { value: "test" } });
    expect(keyInput.value).toBe("TEST");
    expect(screen.getAllByText(/已被其他项目使用/).length).toBeGreaterThan(0);
    expect(screen.getByTestId("project-create-submit")).toBeDisabled();

    fireEvent.change(keyInput, { target: { value: "q4plan" } });
    expect(keyInput.value).toBe("Q4PLAN");
    expect(screen.getByTestId("project-create-submit")).not.toBeDisabled();
  });

  test("backend duplicate key error maps to friendly Chinese message", () => {
    const err = new ApiError({ status: 409, message: "project key already exists" });
    expect(taskboardErrorMessage(err, "创建项目失败")).toMatch(/项目标识已被占用/);
  });
});

test("P1-1: simplified personal create collapses templates into 高级设置, helper is optional, explicit customization still requires helper", async () => {
  vi.spyOn(taskboardApi, "listProjects").mockResolvedValue([]);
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

test("A4: 项目名称输入框在中文 IME 组词期按 Enter 不触发提交", async () => {
  vi.spyOn(taskboardApi, "listProjects").mockResolvedValue([]);
  const auth = createMemoryAuthSession(() => {}, "tok");
  const create = vi.fn(async (_input: unknown) => null);
  render(
    <ToastProvider>
      <ProjectSettings
        auth={auth}
        agents={[]}
        current={null}
        mode="create"
        onCreate={create}
        onPatch={async () => null}
        onArchive={async () => false}
        onUnarchive={async () => false}
      />
    </ToastProvider>,
  );

  const nameInput = screen.getByTestId("project-name");
  fireEvent.change(nameInput, { target: { value: "季度复盘" } });
  fireEvent.keyDown(nameInput, { key: "Enter", isComposing: true });
  fireEvent.keyDown(nameInput, { key: "Enter", keyCode: 229 });
  expect(create).not.toHaveBeenCalled();

  fireEvent.keyDown(nameInput, { key: "Enter" });
  await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
});
