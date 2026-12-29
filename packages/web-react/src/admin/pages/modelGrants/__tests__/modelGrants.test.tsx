import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("../../../lib/adminApi", () => ({
  adminGet: vi.fn(),
  adminSend: vi.fn(),
  ApiError: class ApiError extends Error {
    status?: number;
  },
}));

import { adminGet, adminSend } from "../../../lib/adminApi";
import ModelGrantsPage from "../index";

function mockGet(granted: string[] = []) {
  vi.mocked(adminGet).mockImplementation(async (path: string) => {
    if (path === "/users") return { rows: [{ id: "1001", email: "a@b.com" }] };
    if (path === "/pricing") {
      return {
        rows: [
          { model_id: "gpt-x", display_name: "GPT X", visibility: "admin", enabled: true },
          { model_id: "pub-model", display_name: "Public", visibility: "public", enabled: true },
        ],
      };
    }
    if (path === "/users/1001/model-grants") {
      return { rows: granted.map((m) => ({ model_id: m })) };
    }
    throw new Error(`unexpected ${path}`);
  });
}

beforeEach(() => {
  mockGet();
  vi.mocked(adminSend).mockResolvedValue({});
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("ModelGrantsPage", () => {
  test("查询用户 → 只列受限模型(public 不列),授权 → POST", async () => {
    render(<ModelGrantsPage />);
    fireEvent.change(screen.getByPlaceholderText("用户邮箱 或 UID"), {
      target: { value: "a@b.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: "查询" }));

    // 受限模型出现,public 模型不出现
    expect(await screen.findByText("gpt-x")).toBeTruthy();
    expect(screen.queryByText("pub-model")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "授权" }));
    await waitFor(() => {
      expect(vi.mocked(adminSend)).toHaveBeenCalledWith("POST", "/users/1001/model-grants", {
        model_id: "gpt-x",
      });
    });
  });

  test("已授权模型显示撤销 → 二次确认后 DELETE", async () => {
    mockGet(["gpt-x"]);
    render(<ModelGrantsPage />);
    fireEvent.change(screen.getByPlaceholderText("用户邮箱 或 UID"), {
      target: { value: "a@b.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: "查询" }));
    fireEvent.click(await screen.findByRole("button", { name: "撤销" }));
    expect(await screen.findByText("撤销模型授权 gpt-x？")).toBeTruthy();
    expect(vi.mocked(adminSend)).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "确认撤销" }));
    await waitFor(() => {
      expect(vi.mocked(adminSend)).toHaveBeenCalledWith(
        "DELETE",
        "/users/1001/model-grants/gpt-x",
      );
    });
  });

  test("多用户模糊命中展示候选列表供点选，选中后展示授权摘要", async () => {
    vi.mocked(adminGet).mockImplementation(async (path: string) => {
      if (path === "/users") {
        return {
          rows: [
            { id: "1001", email: "alex1@example.com" },
            { id: "1002", email: "alex2@example.com" },
          ],
        };
      }
      if (path === "/pricing") {
        return {
          rows: [{ model_id: "gpt-x", display_name: "GPT X", visibility: "admin", enabled: true }],
        };
      }
      if (path === "/users/1002/model-grants") return { rows: [{ model_id: "gpt-x" }] };
      throw new Error(`unexpected ${path}`);
    });
    render(<ModelGrantsPage />);
    fireEvent.change(screen.getByPlaceholderText("用户邮箱 或 UID"), {
      target: { value: "alex" },
    });
    fireEvent.click(screen.getByRole("button", { name: "查询" }));
    expect(await screen.findByText(/找到 2 名匹配用户/)).toBeTruthy();
    fireEvent.click(screen.getByText("alex2@example.com"));
    expect(await screen.findByText("受限模型总数")).toBeTruthy();
    expect(screen.getByText("该用户已授权")).toBeTruthy();
    expect(screen.getByText("仅管理员")).toBeTruthy();
    expect(screen.getByText("已授权")).toBeTruthy();
  });

  test("支持 URL #tab=modelGrants&user=1001 自动预查", async () => {
    vi.mocked(adminGet).mockImplementation(async (path: string) => {
      if (path === "/users/1001/detail") return { user: { id: "1001", email: "deep@b.com" } };
      if (path === "/pricing") {
        return {
          rows: [{ model_id: "gpt-x", display_name: "GPT X", visibility: "hidden", enabled: true }],
        };
      }
      if (path === "/users/1001/model-grants") return { rows: [] };
      throw new Error(`unexpected ${path}`);
    });
    window.location.hash = "#tab=modelGrants&user=1001";
    try {
      render(<ModelGrantsPage />);
      expect(await screen.findByText("deep@b.com")).toBeTruthy();
      expect(await screen.findByText("gpt-x")).toBeTruthy();
      expect(screen.getByText("已隐藏")).toBeTruthy();
      expect(screen.getByText("未授权")).toBeTruthy();
    } finally {
      window.location.hash = "";
    }
  });
});
