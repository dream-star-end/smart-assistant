import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";
import { ExpertAvatar } from "./ExpertAvatar";

afterEach(cleanup);

describe("ExpertAvatar 降级链优先级与一致性（Exp-P2-1）", () => {
  test("显式 avatarUrl 优先级最高，加载失败后按 内置插画 > fallbackEmoji > 首字 依次降级", () => {
    const { container } = render(
      <ExpertAvatar
        slug="coding-assistant"
        name="编程专家"
        avatarUrl="https://cdn.example.com/custom.webp"
        fallbackEmoji="💻"
        size={48}
      />,
    );

    const root = container.firstElementChild as HTMLElement;
    expect(root).toHaveAttribute("data-avatar-mode", "image");
    expect(root).toHaveAttribute("data-avatar-fallback", "false");

    // 1. 显式 avatarUrl 优先
    const customImg = screen.getByRole("img", { name: "编程专家" });
    expect(customImg).toHaveAttribute("src", "https://cdn.example.com/custom.webp");

    // 2. 显式 avatarUrl 失败 -> 降级到内置定制插画
    fireEvent.error(customImg);
    const builtinImg = screen.getByRole("img", { name: "编程专家" });
    expect(builtinImg).toHaveAttribute("src", "/assets/experts/coding-assistant.webp");
    expect(root).toHaveAttribute("data-avatar-mode", "image");

    // 3. 内置插画也失败 -> 降级到 fallbackEmoji + 柔和配色底
    fireEvent.error(builtinImg);
    expect(root.querySelector("img")).toBeNull();
    expect(root).toHaveAttribute("data-avatar-fallback", "true");
    expect(root).toHaveAttribute("data-avatar-mode", "emoji");
    expect(screen.getByTestId("expert-avatar-emoji")).toHaveTextContent("💻");
    expect(root.style.backgroundImage).toContain("color-mix");
  });

  test("内置官方专家未传显式 avatarUrl 时保持精美定制插画，不被 fallbackEmoji 覆盖", () => {
    render(
      <ExpertAvatar
        slug="research-assistant"
        name="科研专家"
        fallbackEmoji="🔬"
        size={44}
      />,
    );

    const img = screen.getByRole("img", { name: "科研专家" });
    expect(img).toHaveAttribute("src", "/assets/experts/research-assistant.webp");
    expect(screen.queryByTestId("expert-avatar-emoji")).not.toBeInTheDocument();
  });

  test("私用/社区自定义专家无插画时优先渲染非空 fallbackEmoji（含复合 ZWJ Emoji）与稳定柔和背景", () => {
    const { container, rerender } = render(
      <ExpertAvatar
        slug="legal-advisor"
        name="法律顾问"
        fallbackEmoji="⚖️"
        size={48}
      />,
    );

    const root = container.firstElementChild as HTMLElement;
    expect(root).toHaveAttribute("data-avatar-fallback", "true");
    expect(root).toHaveAttribute("data-avatar-mode", "emoji");
    expect(root).toHaveAttribute("role", "img");
    expect(root).toHaveAttribute("aria-label", "法律顾问");
    expect(screen.getByTestId("expert-avatar-emoji")).toHaveTextContent("⚖️");
    const firstBackdrop = root.style.backgroundImage;
    expect(firstBackdrop).toContain("linear-gradient");

    // 同 slug 稳定命中同一柔和配色底
    rerender(
      <ExpertAvatar
        slug="legal-advisor"
        name="法律顾问"
        fallbackEmoji="🧑‍🚀"
        size={48}
      />,
    );
    expect(screen.getByTestId("expert-avatar-emoji")).toHaveTextContent("🧑‍🚀");
    expect((container.firstElementChild as HTMLElement).style.backgroundImage).toBe(firstBackdrop);
  });

  test("无插画且 fallbackEmoji 为空或纯空白时降级为名称首字，名称也为空时降级为 Sparkles 图标", () => {
    const { container, rerender } = render(
      <ExpertAvatar slug="custom-empty" name="周报写作官" fallbackEmoji="   " size={44} />,
    );

    const root = container.firstElementChild as HTMLElement;
    expect(root).toHaveAttribute("data-avatar-mode", "initial");
    expect(root).toHaveTextContent("周");
    expect(screen.queryByTestId("expert-avatar-emoji")).not.toBeInTheDocument();

    rerender(<ExpertAvatar slug="custom-icon" name="   " fallbackEmoji={null} size={44} />);
    expect(container.firstElementChild).toHaveAttribute("data-avatar-mode", "icon");
    expect(container.querySelector("svg")).toBeInTheDocument();
  });
});
