import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, api } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import { taskboardApi } from "../../lib/taskboard";
import type { AuthSession } from "../../lib/types";
import { ToastProvider } from "../ui";
import { SaveToProjectDialog, type SaveToProjectRequest } from "./SaveToProjectDialog";

const BOARD = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const scopeBoards = { current: [{ id: BOARD }] as Array<{ id: string }> };
const setToken = vi.fn();
vi.mock("../../hooks/useProjectScope", () => ({
  useProjectScope: () => ({ refreshWorkProjects: async () => scopeBoards.current, setToken }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  setToken.mockClear();
});

function setup(kind: "memory" | "skill", text = "## Release rules\n每周五发版，发版前跑冒烟。") {
  const auth = createMemoryAuthSession(() => {}, "tok");
  const current = { auth: auth as AuthSession };
  const request: SaveToProjectRequest = {
    kind,
    text,
    sessionId: "sess-1",
    boardProjectId: BOARD,
    projectName: "自用版",
    auth,
    epoch: auth.snapshot().epoch,
    nonce: 1,
  };
  const onClose = vi.fn();
  const onShowSurface = vi.fn();
  const prepareBoard = vi.fn(async () => true);
  // Like App: closing clears the request, so the modal goes away and the toast is reachable.
  function Harness() {
    const [req, setReq] = useState<SaveToProjectRequest | null>(request);
    return (
      <SaveToProjectDialog
        request={req}
        onClose={() => {
          onClose();
          setReq(null);
        }}
        currentAuth={() => current.auth}
        prepareBoard={prepareBoard}
        onShowSurface={onShowSurface}
      />
    );
  }
  render(
    <ToastProvider>
      <Harness />
    </ToastProvider>,
  );
  return { auth, current, onClose, onShowSurface, prepareBoard };
}

describe("SaveToProjectDialog 记住这条", () => {
  it("prefills readable title, collapses filename into 高级, allows optional override, and toasts with a link to 记忆", async () => {
    const create = vi.spyOn(taskboardApi, "createProjectMemory").mockResolvedValue({ ok: true, candidate: {} as never });
    const h = setup("memory");
    const dialog = screen.getByRole("dialog");
    const title = within(dialog).getByRole("textbox", { name: /标题/ }) as HTMLInputElement;
    expect(title.value).toBe("Release rules");
    const advanced = within(dialog).getByTestId("save-memory-advanced") as HTMLDetailsElement;
    expect(advanced.open).toBe(false);
    const slugInput = within(dialog).getByTestId("save-memory-slug") as HTMLInputElement;
    expect(slugInput.placeholder).toMatch(/^release-rules-\d{8}-[0-9a-z]{4}$/);
    const content = within(dialog).getByRole("textbox", { name: "记忆内容" }) as HTMLTextAreaElement;
    expect(content.value).toBe("## Release rules\n每周五发版，发版前跑冒烟。");
    fireEvent.change(slugInput, { target: { value: "release-rules" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "记住" }));
    await waitFor(() => expect(h.onClose).toHaveBeenCalled());
    expect(h.prepareBoard).toHaveBeenCalledWith(BOARD);
    expect(create).toHaveBeenCalledWith(h.auth, BOARD, {
      slug: "release-rules.md",
      content: "## Release rules\n每周五发版，发版前跑冒烟。",
      sourceSession: "sess-1",
    });
    expect(await screen.findByText("已记到项目记忆")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "打开记忆" }));
    await waitFor(() => expect(h.onShowSurface).toHaveBeenCalledWith("memory"));
    expect(setToken).toHaveBeenCalledWith(BOARD);
  });

  it("Chinese title saves smoothly with stable auto-generated ASCII filename; only invalid manual filename blocks saving", async () => {
    const create = vi.spyOn(taskboardApi, "createProjectMemory").mockResolvedValue({ ok: true, candidate: {} as never });
    setup("memory", "每周五下午发版前先跑冒烟测试。");
    const dialog = screen.getByRole("dialog");
    const title = within(dialog).getByRole("textbox", { name: /标题/ }) as HTMLInputElement;
    fireEvent.change(title, { target: { value: "周五发版规范" } });
    expect(within(dialog).getByRole("button", { name: "记住" })).not.toBeDisabled();

    // 手动在高级里输入非法文件名才拦住
    const slugInput = within(dialog).getByTestId("save-memory-slug");
    fireEvent.change(slugInput, { target: { value: "中文名" } });
    expect(within(dialog).getByRole("button", { name: "记住" })).toBeDisabled();
    expect(create).not.toHaveBeenCalled();

    // 清空自定义文件名恢复自动生成后可正常保存
    fireEvent.change(slugInput, { target: { value: "" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "记住" }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    expect(create).toHaveBeenCalledWith(
      expect.anything(),
      BOARD,
      expect.objectContaining({
        slug: expect.stringMatching(/^note-\d{8}-[0-9a-z]{4}\.md$/),
        content: "# 周五发版规范\n\n每周五下午发版前先跑冒烟测试。",
      }),
    );
  });

  it("account switch mid-way: stops, closes, no toast", async () => {
    let release!: () => void;
    const create = vi.spyOn(taskboardApi, "createProjectMemory");
    const h = setup("memory");
    h.prepareBoard.mockImplementation(
      () =>
        new Promise<boolean>((r) => {
          release = () => r(true);
        }),
    );
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "记住" }));
    await waitFor(() => expect(h.prepareBoard).toHaveBeenCalled());
    h.current.auth = createMemoryAuthSession(() => {}, "other");
    release();
    await waitFor(() => expect(h.onClose).toHaveBeenCalled());
    expect(create).not.toHaveBeenCalled();
    expect(screen.queryByText("已记到项目记忆")).toBeNull();
  });
});

describe("SaveToProjectDialog 存为项目技能", () => {
  it("creates the skill with readable title and auto-generated ID, retrying once on 409", async () => {
    const update = vi.spyOn(api, "createSkill").mockResolvedValue({ ok: true });
    vi.spyOn(taskboardApi, "getProjectContext")
      .mockResolvedValueOnce({ version: 1, skillOverlay: [] })
      .mockResolvedValueOnce({ version: 2, skillOverlay: [] });
    const put = vi
      .spyOn(taskboardApi, "putProjectContext")
      .mockRejectedValueOnce(new ApiError({ status: 409, message: "version_conflict" }))
      .mockResolvedValueOnce({ ok: true, context: { version: 3, instructions: null } });
    const h = setup("skill");
    const dialog = screen.getByRole("dialog");
    expect((within(dialog).getByRole("textbox", { name: /名称/ }) as HTMLInputElement).value).toBe("Release rules");
    expect((within(dialog).getByRole("textbox", { name: /什么时候用/ }) as HTMLInputElement).value).toBe("Release rules");
    const advanced = within(dialog).getByTestId("save-skill-advanced") as HTMLDetailsElement;
    expect(advanced.open).toBe(false);
    expect((within(dialog).getByTestId("save-skill-id") as HTMLInputElement).placeholder).toBe("release-rules");
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await screen.findByText("已存为项目技能")).toBeInTheDocument();
    expect(h.onClose).toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(h.auth, "release-rules", {
      description: "Release rules",
      body: "## Release rules\n每周五发版，发版前跑冒烟。",
    });
    expect(put).toHaveBeenCalledTimes(2);
    expect(put).toHaveBeenLastCalledWith(h.auth, BOARD, { expectedVersion: 2, skillNames: ["release-rules"] });
  });

  it("Chinese skill title generates stable ASCII ID automatically without exposing ID rule in main form", async () => {
    const update = vi.spyOn(api, "createSkill").mockResolvedValue({ ok: true });
    vi.spyOn(taskboardApi, "getProjectContext").mockResolvedValue({ version: 1, skillOverlay: [] });
    vi.spyOn(taskboardApi, "putProjectContext").mockResolvedValue({ ok: true, context: { version: 2, instructions: null } });
    setup("skill", "按模块整理每周进展和风险。");
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByRole("textbox", { name: /名称/ }), { target: { value: "周报整理" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringMatching(/^skill-\d{8}-[0-9a-z]{4}$/),
      expect.objectContaining({
        body: "# 周报整理\n\n按模块整理每周进展和风险。",
      }),
    );
  });

  it("a taken ID opens 高级 automatically with a field error", async () => {
    // The server refuses the create (412); nothing is overwritten and the project is not touched.
    const create = vi
      .spyOn(api, "createSkill")
      .mockRejectedValue(new ApiError({ status: 412, message: "skill already exists" }));
    const put = vi.spyOn(taskboardApi, "putProjectContext");
    const h = setup("skill");
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    expect(await within(dialog).findByText(/已有同名技能/)).toBeInTheDocument();
    expect((within(dialog).getByTestId("save-skill-advanced") as HTMLDetailsElement).open).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
    expect(put).not.toHaveBeenCalled();
    expect(h.onClose).not.toHaveBeenCalled();
    const idInput = within(dialog).getByTestId("save-skill-id") as HTMLInputElement;
    fireEvent.change(idInput, { target: { value: "Release-Rules-2" } });
    expect(idInput.value).toBe("release-rules-2");
    expect(within(dialog).queryByText(/已有同名技能/)).toBeNull();
  });
});
