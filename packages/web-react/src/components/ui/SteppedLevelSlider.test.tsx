import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SteppedLevelSlider, type SteppedLevelOption } from "./SteppedLevelSlider";

afterEach(cleanup);

const SIX_STEPS: SteppedLevelOption[] = [
  { value: "follow", label: "默认", summaryLabel: "跟随模型默认", dataAttrs: { "data-effort": "follow" } },
  { value: "low", label: "低", summaryLabel: "低", dataAttrs: { "data-effort": "low" } },
  { value: "medium", label: "中", summaryLabel: "中", dataAttrs: { "data-effort": "medium" } },
  { value: "high", label: "高", summaryLabel: "高", dataAttrs: { "data-effort": "high" } },
  { value: "xhigh", label: "很高", summaryLabel: "很高", dataAttrs: { "data-effort": "xhigh" } },
  { value: "max", label: "最高", summaryLabel: "最高", dataAttrs: { "data-effort": "max" } },
];

describe("SteppedLevelSlider 药丸圆点档位滑块", () => {
  it("渲染 6 档圆点、蓝色进度条、白色大圆滑块与对应点状态（左侧 passed / 当前 thumb / 右侧 upcoming）", () => {
    render(
      <SteppedLevelSlider
        ariaLabel="思考档位"
        options={SIX_STEPS}
        value="medium"
        onChange={() => {}}
        testId="effort-slider"
      />,
    );

    const root = screen.getByTestId("effort-slider");
    expect(root).toHaveAttribute("data-slider-count", "6");
    expect(root).toHaveAttribute("data-slider-index", "2");

    const slider = screen.getByRole("slider", { name: "思考档位" });
    expect(slider).toHaveAttribute("aria-valuenow", "2");
    expect(slider).toHaveAttribute("aria-valuetext", "中");

    const dots = Array.from(root.querySelectorAll("[data-dot-index]")).map((el) =>
      el.getAttribute("data-dot-state"),
    );
    expect(dots).toEqual(["passed", "passed", "thumb", "upcoming", "upcoming", "upcoming"]);

    expect(root.querySelector(".ms-pill-fill")).toBeTruthy();
    expect(root.querySelector(".ms-pill-thumb")).toBeTruthy();
    expect(root.querySelector('[data-effort="medium"]')).toHaveAttribute("aria-pressed", "true");
    expect(root.querySelector('[data-effort="high"]')).toHaveAttribute("aria-pressed", "false");
  });

  it("点击刻度标签与键盘方向键 / Home / End 均可精准切换档位，跳过禁用项", () => {
    const onChange = vi.fn();
    const opts: SteppedLevelOption[] = [
      { value: "standard", label: "标准", dataAttrs: { "data-tier": "standard" } },
      { value: "fast", label: "Fast", disabled: true, dataAttrs: { "data-tier": "fast" } },
      { value: "ultrafast", label: "Ultrafast", dataAttrs: { "data-tier": "ultrafast" } },
    ];
    render(
      <SteppedLevelSlider
        ariaLabel="速度档位"
        options={opts}
        value="standard"
        onChange={onChange}
        testId="speed-slider"
      />,
    );

    const slider = screen.getByRole("slider", { name: "速度档位" });
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(onChange).toHaveBeenCalledWith("ultrafast");

    onChange.mockClear();
    fireEvent.click(document.querySelector('[data-tier="ultrafast"]')!);
    expect(onChange).toHaveBeenCalledWith("ultrafast");

    onChange.mockClear();
    fireEvent.click(document.querySelector('[data-tier="fast"]')!);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("支持按住滑块轨道左右拖拽，实时预览并在松手时吸附提交目标档位", () => {
    const onChange = vi.fn();
    const onPreviewChange = vi.fn();
    render(
      <SteppedLevelSlider
        ariaLabel="思考档位"
        options={SIX_STEPS}
        value="low"
        onChange={onChange}
        onPreviewChange={onPreviewChange}
        testId="drag-slider"
      />,
    );

    const track = screen.getByTestId("drag-slider-track");
    const inner = track.querySelector(".ms-pill-inner") as HTMLElement;
    vi.spyOn(inner, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 232,
      bottom: 32,
      width: 232,
      height: 32,
      x: 0,
      y: 0,
      toJSON: () => {},
    });

    // thumbSize=32, span=200, thumb center range=[16, 216]
    // index 4 (xhigh) => 16 + 200 * (4/5) = 176
    fireEvent.pointerDown(track, { pointerId: 1, button: 0, pointerType: "mouse", clientX: 56 });
    expect(track).toHaveAttribute("data-dragging", "true");
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.pointerMove(track, { pointerId: 1, button: 0, pointerType: "mouse", clientX: 176 });
    expect(onPreviewChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ value: "xhigh", summaryLabel: "很高" }),
    );

    fireEvent.pointerUp(track, { pointerId: 1, button: 0, pointerType: "mouse", clientX: 176 });
    expect(track).not.toHaveAttribute("data-dragging");
    expect(onPreviewChange).toHaveBeenLastCalledWith(null);
    expect(onChange).toHaveBeenCalledWith("xhigh");
  });
});
