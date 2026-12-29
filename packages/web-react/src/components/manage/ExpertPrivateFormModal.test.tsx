import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ApiError, api } from "../../lib/api";
import { createMemoryAuthSession } from "../../lib/authSession";
import { expertLocalApi } from "../../lib/expertLocalApi";
import type { AuthSession } from "../../lib/types";
import { ExpertPrivateFormModal } from "./ExpertPrivateFormModal";

const auth: AuthSession = createMemoryAuthSession(() => {}, "tok-private");

beforeEach(() => {
  vi.spyOn(api, "getPublicModels").mockResolvedValue({ models: [] } as never);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ExpertPrivateFormModal 人设加载失败保护（P0-2）", () => {
  test("读取现有人设非 404 失败时展示错误提示与重试按钮，且禁止提交保存防止清空原人设", async () => {
    const getPersona = vi
      .spyOn(expertLocalApi, "getAgentPersona")
      .mockRejectedValueOnce(new ApiError({ status: 500, message: "服务端临时故障" }))
      .mockResolvedValueOnce({ text: "保留的原始人设内容", path: "persona.md" });
    const updatePrivateAgent = vi.spyOn(expertLocalApi, "updatePrivateAgent").mockResolvedValue({
      id: "my-coach",
      displayName: "英语教练",
      source: "private",
    });

    render(
      <ExpertPrivateFormModal
        open
        auth={auth}
        mode="edit"
        initialExpert={{ id: "my-coach", name: "英语教练", description: "口语陪练" }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    const errBanner = await screen.findByTestId("expert-private-persona-error");
    expect(errBanner).toHaveTextContent("服务端临时故障");
    expect(screen.getByTestId("expert-private-submit")).toBeDisabled();
    expect(screen.getByTestId("expert-private-persona-input")).toBeDisabled();

    // 点击重试加载成功后恢复原人设并解锁提交
    fireEvent.click(screen.getByTestId("expert-private-persona-retry"));
    await waitFor(() => expect(getPersona).toHaveBeenCalledTimes(2));
    expect(await screen.findByDisplayValue("保留的原始人设内容")).toBeInTheDocument();
    expect(screen.queryByTestId("expert-private-persona-error")).not.toBeInTheDocument();
    expect(screen.getByTestId("expert-private-submit")).toBeEnabled();

    fireEvent.click(screen.getByTestId("expert-private-submit"));
    await waitFor(() =>
      expect(updatePrivateAgent).toHaveBeenCalledWith(
        auth,
        "my-coach",
        expect.objectContaining({ personaText: "保留的原始人设内容" }),
      ),
    );
  });

  test("读取现有人设返回 404（尚无人设文件）时不报错且允许正常保存", async () => {
    vi.spyOn(expertLocalApi, "getAgentPersona").mockRejectedValueOnce(new ApiError({ status: 404, message: "not found" }));

    render(
      <ExpertPrivateFormModal
        open
        auth={auth}
        mode="edit"
        initialExpert={{ id: "my-new", name: "新私用专家" }}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByTestId("expert-private-submit")).toBeEnabled());
    expect(screen.queryByTestId("expert-private-persona-error")).not.toBeInTheDocument();
  });
});
