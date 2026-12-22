import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createMemoryAuthSession } from "../lib/authSession";
import { ApiError, api } from "../lib/api";
import { BRAND } from "../lib/brand";
import {
  DesktopEnrollPage,
  enrollNavigation,
  parseEnrollmentId,
  parsePublicName,
} from "./DesktopEnrollPage";

const UUID = "550e8400-e29b-41d4-a716-446655440000";
const CODE = "c".repeat(64);
const DEEP_LINK = `openclaude://enroll/callback?enrollment_id=${UUID}&code=${CODE}`;

vi.mock("../lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      confirmDesktopEnroll: vi.fn(),
      revokeDesktopDevice: vi.fn(),
    },
  };
});

const confirmMock = api.confirmDesktopEnroll as unknown as ReturnType<typeof vi.fn>;
const revokeMock = api.revokeDesktopDevice as unknown as ReturnType<typeof vi.fn>;
const auth = createMemoryAuthSession(() => {}, "tok-enroll");

function go(search: string) {
  window.history.replaceState({}, "", `/desktop/enroll${search}`);
}

beforeEach(() => {
  confirmMock.mockReset();
  revokeMock.mockReset();
  go(`?enrollment_id=${UUID}`);
});

afterEach(() => {
  cleanup();
  window.history.replaceState({}, "", "/");
  vi.restoreAllMocks();
});

describe("parseEnrollmentId", () => {
  test("合法 uuid 通过，非法值返回 null（不发请求）", () => {
    expect(parseEnrollmentId(`?enrollment_id=${UUID}`)).toBe(UUID);
    expect(parseEnrollmentId("?enrollment_id=not-a-uuid")).toBeNull();
    expect(parseEnrollmentId("?enrollment_id=")).toBeNull();
    expect(parseEnrollmentId("")).toBeNull();
    expect(parseEnrollmentId("?foo=1")).toBeNull();
  });

  test("计算机名缺省为 null", () => {
    expect(parsePublicName(`?enrollment_id=${UUID}`)).toBeNull();
    expect(parsePublicName(`?enrollment_id=${UUID}&public_name=DESKTOP-A`)).toBe("DESKTOP-A");
  });
});

describe("DesktopEnrollPage", () => {
  test("uuid 非法：显示链接无效且不发请求", () => {
    go("?enrollment_id=not-a-uuid");
    render(<DesktopEnrollPage auth={auth} />);
    expect(screen.getByRole("alert")).toHaveTextContent("链接无效");
    expect(screen.queryByRole("button", { name: "授权这台电脑" })).not.toBeInTheDocument();
    expect(confirmMock).not.toHaveBeenCalled();
    expect(document.body.textContent).toMatch(/链接无效/);
  });

  // L-16:无效链接不能只剩一句话 —— 说清在哪重新发起,并给「返回首页」出口。
  test("uuid 非法：提示如何重新发起,并有返回首页的出口", () => {
    go("?enrollment_id=not-a-uuid");
    const assign = vi.spyOn(enrollNavigation, "assign").mockImplementation(() => {});
    render(<DesktopEnrollPage auth={auth} />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(`请回到${BRAND.name}桌面版里重新开启`);
    expect(document.body.textContent).not.toContain(BRAND.nameEn);
    fireEvent.click(screen.getByRole("button", { name: "返回首页" }));
    expect(assign).toHaveBeenCalledWith("/");
  });

  test("取消走同一条可测导航缝回首页", () => {
    const assign = vi.spyOn(enrollNavigation, "assign").mockImplementation(() => {});
    render(<DesktopEnrollPage auth={auth} />);
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(assign).toHaveBeenCalledWith("/");
    expect(confirmMock).not.toHaveBeenCalled();
  });

  test("已登录可确认：展示统一中文品牌文案，不暴露 Clarvy 与底层术语，不自动确认，电脑名称缺省不显示", () => {
    render(<DesktopEnrollPage auth={auth} />);
    expect(screen.getByRole("heading", { name: "授权这台电脑" })).toBeInTheDocument();
    expect(
      screen.getByText(`允许${BRAND.name}在这台电脑上读写你选择的文件夹`),
    ).toBeInTheDocument();
    expect(screen.queryByText("电脑名称")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "授权这台电脑" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "取消" })).toBeInTheDocument();
    expect(confirmMock).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain(BRAND.nameEn);
    expect(document.body.textContent).not.toContain("openclaude://");
  });

  test("确认成功 → assign 深链；code 不出现在 DOM 文本", async () => {
    confirmMock.mockResolvedValue({ enrollmentId: UUID, deepLink: DEEP_LINK });
    const assign = vi.spyOn(enrollNavigation, "assign").mockImplementation(() => {});
    render(<DesktopEnrollPage auth={auth} />);
    fireEvent.click(screen.getByRole("button", { name: "授权这台电脑" }));
    await waitFor(() => expect(confirmMock).toHaveBeenCalledWith(auth, UUID));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(DEEP_LINK));
    expect(screen.getByRole("status")).toHaveTextContent(`授权完成，正在返回${BRAND.name}`);
    expect(document.body.textContent).not.toContain(CODE);
    expect(document.body.textContent).not.toContain(BRAND.nameEn);
    expect(document.body.textContent).not.toContain("openclaude://");
    expect(screen.getByRole("button", { name: `打开${BRAND.name}桌面版` })).toBeInTheDocument();
  });

  test("深链被拦时手动打开再次 assign，code 仍不进文本", async () => {
    confirmMock.mockResolvedValue({ enrollmentId: UUID, deepLink: DEEP_LINK });
    const assign = vi.spyOn(enrollNavigation, "assign").mockImplementation(() => {});
    render(<DesktopEnrollPage auth={auth} />);
    fireEvent.click(screen.getByRole("button", { name: "授权这台电脑" }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(DEEP_LINK));
    assign.mockClear();
    fireEvent.click(screen.getByRole("button", { name: `打开${BRAND.name}桌面版` }));
    expect(assign).toHaveBeenCalledWith(DEEP_LINK);
    expect(document.body.textContent).not.toContain(CODE);
  });

  test("409 DEVICE_LIMIT DOM 摘要", async () => {
    confirmMock.mockRejectedValue(
      new ApiError({ status: 409, code: "DEVICE_LIMIT", message: "user already has a live desktop device" }),
    );
    render(<DesktopEnrollPage auth={auth} />);
    fireEvent.click(screen.getByRole("button", { name: "授权这台电脑" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("绑定的电脑已达上限，请先到「设置 → 我的电脑」移除不再使用的电脑。");
    expect(alert).toHaveAttribute("data-device-limit", "true");
    expect(document.body.textContent).not.toContain("user already has a live desktop device");
  });

  test.each([
    [403, "DESKTOP_NOT_ENTITLED", "当前账号暂未开通「我的电脑」功能"],
    [409, "DEVICE_LIMIT", "绑定的电脑已达上限，请先到「设置 → 我的电脑」移除不再使用的电脑。"],
    [409, "ENROLL_INVALID", `授权链接已过期，请在${BRAND.name}桌面版里重新发起`],
    [404, "NOT_FOUND", "当前服务暂未开放「我的电脑」功能"],
    [429, "RATE_LIMITED", "操作过于频繁，请稍后再试"],
  ] as const)("错误码 %s %s 展示指定文案", async (status, code, copy) => {
    confirmMock.mockRejectedValue(
      new ApiError({ status, code, message: "internal english leak" }),
    );
    render(<DesktopEnrollPage auth={auth} />);
    fireEvent.click(screen.getByRole("button", { name: "授权这台电脑" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(copy);
    expect(alert).not.toHaveTextContent("internal english leak");
    expect(document.body.textContent).not.toContain(CODE);
  });

  test("设备已满时转到我的电脑，绝不盲目撤销任一设备", async () => {
    confirmMock.mockRejectedValueOnce(new ApiError({ status: 409, code: "DEVICE_LIMIT", message: "limit" }));
    const assign = vi.spyOn(enrollNavigation, "assign").mockImplementation(() => {});
    render(<DesktopEnrollPage auth={auth} />);
    fireEvent.click(screen.getByRole("button", { name: "授权这台电脑" }));
    fireEvent.click(await screen.findByRole("button", { name: "管理我的电脑" }));
    expect(assign).toHaveBeenCalledWith("/?panel=settings&section=devices");
    expect(revokeMock).not.toHaveBeenCalled();
    expect(confirmMock).toHaveBeenCalledTimes(1);
  });

  test("URL 带 public_name 时展示电脑名称，returning 态提供白话指引且不暴露 openclaude://", async () => {
    go(`?enrollment_id=${UUID}&public_name=DESKTOP-WORK`);
    confirmMock.mockResolvedValue({ enrollmentId: UUID, deepLink: DEEP_LINK });
    vi.spyOn(enrollNavigation, "assign").mockImplementation(() => {});

    render(<DesktopEnrollPage auth={auth} />);
    expect(screen.getByText("电脑名称")).toBeInTheDocument();
    expect(screen.getByText("DESKTOP-WORK")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "授权这台电脑" }));
    const guidance = await screen.findByTestId("enroll-returning-guidance");
    expect(guidance).toHaveTextContent(`允许打开${BRAND.name}桌面版`);
    expect(guidance).not.toHaveTextContent("openclaude://");
    expect(document.body.textContent).not.toContain(CODE);
  });
});
