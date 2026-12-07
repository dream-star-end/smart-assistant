import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PRODUCT_CAPABILITIES } from "../../lib/productCapabilities";
import { TUTORIAL_MEDIA, tutorialById } from "../../lib/tutorialCatalog";
import { Modal } from "../ui";
import { FeatureHelpModal } from "./FeatureHelpModal";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("FeatureHelpModal（单一功能图文+视频轻弹窗）", () => {
  it("专注呈现当前功能的图文步骤、实景截图、实用建议与留意，绝不出现重型帮助中心导航", () => {
    const onOpenChange = vi.fn();
    render(
      <FeatureHelpModal
        open
        topicId={PRODUCT_CAPABILITIES.connectors.id}
        onOpenChange={onOpenChange}
      />,
    );

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByTestId("feature-help-modal")).toHaveAttribute(
      "data-help-topic",
      "connectors",
    );
    expect(within(dialog).getByText("管理插件的外部应用账号")).toBeInTheDocument();
    expect(within(dialog).getByText("图文操作步骤")).toBeInTheDocument();
    expect(within(dialog).getByText("共 4 步")).toBeInTheDocument();

    // 4 步实景截图均已挂载
    for (let step = 1; step <= 4; step += 1) {
      const btn = within(dialog).getByTestId(`help-step-image-${step}`);
      const img = within(btn).getByRole("img");
      expect(img).toHaveAttribute("src", `/tutorials/steps/connectors-step-${step}.webp`);
    }

    // 绝不出现全屏 TutorialCenter 的冗余导航、搜索框、左侧目录或跳离 CTA
    expect(screen.queryByRole("tablist", { name: "帮助与经验导航" })).not.toBeInTheDocument();
    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "全部能力目录" })).not.toBeInTheDocument();
    expect(screen.queryByText("返回速查板")).not.toBeInTheDocument();
    expect(screen.queryByText("现在去真实功能里试一遍")).not.toBeInTheDocument();
    expect(screen.queryByText("接着了解")).not.toBeInTheDocument();

    // 点击底部「我知道了」关闭弹窗
    fireEvent.click(within(dialog).getByRole("button", { name: "我知道了" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("点击播放视频后按 MP4 优先 + WebM 兜底双 source 渲染，失败时平滑降级回高清封面", () => {
    render(
      <FeatureHelpModal
        open
        topicId={PRODUCT_CAPABILITIES.schedules.id}
        onOpenChange={vi.fn()}
      />,
    );

    const media = TUTORIAL_MEDIA["schedules-reminders"];
    expect(media.videoMp4).toBe("/tutorials/schedules-reminders.mp4");

    // 默认展示 poster 封面 + 播放按钮
    expect(screen.getByRole("img", { name: media.caption })).toHaveAttribute(
      "src",
      "/tutorials/schedules-reminders.webp",
    );

    fireEvent.click(screen.getByRole("button", { name: "播放操作演示" }));

    const video = document.querySelector("video");
    expect(video).not.toBeNull();
    const sources = Array.from(video!.querySelectorAll("source"));
    expect(sources).toHaveLength(2);
    expect(sources[0]).toHaveAttribute("src", "/tutorials/schedules-reminders.mp4");
    expect(sources[0]).toHaveAttribute("type", "video/mp4");
    expect(sources[1]).toHaveAttribute("src", "/tutorials/schedules-reminders.webm");
    expect(sources[1]).toHaveAttribute("type", "video/webm");

    // 模拟播放出错 -> 降级回封面截图并给出友好提示与重试入口
    fireEvent.error(video!);
    expect(screen.getByText(/演示视频暂不可播放/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "重试播放" })).toBeInTheDocument();
  });

  it("点击步骤截图打开轻型大图查看器，支持左右切图且关闭大图不关闭外层帮助弹窗", () => {
    const onOpenChange = vi.fn();
    render(
      <FeatureHelpModal
        open
        topicId={PRODUCT_CAPABILITIES.skills.id}
        onOpenChange={onOpenChange}
      />,
    );

    fireEvent.click(screen.getByTestId("help-step-image-1"));
    const lightbox = screen.getByTestId("feature-help-lightbox");
    expect(lightbox).toBeInTheDocument();
    expect(within(lightbox).getByText("(1/4)")).toBeInTheDocument();

    // 切换到下一张与上一张
    fireEvent.click(within(lightbox).getByRole("button", { name: "下一张步骤截图" }));
    expect(within(lightbox).getByText("(2/4)")).toBeInTheDocument();
    fireEvent.click(within(lightbox).getByRole("button", { name: "上一张步骤截图" }));
    expect(within(lightbox).getByText("(1/4)")).toBeInTheDocument();

    // 关闭大图预览仅关闭 Lightbox，外层 FeatureHelpModal 依然保持打开
    fireEvent.click(within(lightbox).getByRole("button", { name: "关闭大图预览" }));
    expect(screen.queryByTestId("feature-help-lightbox")).not.toBeInTheDocument();
    expect(screen.getByTestId("feature-help-modal")).toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("示例话术支持一键复制并显示实时反馈", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const topic = tutorialById(PRODUCT_CAPABILITIES.memory.id);
    render(
      <FeatureHelpModal
        open
        topicId={PRODUCT_CAPABILITIES.memory.id}
        onOpenChange={vi.fn()}
      />,
    );

    const copyBtn = screen.getByRole("button", { name: "复制示例" });
    fireEvent.click(copyBtn);

    await waitFor(() => expect(writeText).toHaveBeenCalledWith(topic.example));
    expect(await screen.findByRole("button", { name: "已复制" })).toBeInTheDocument();
  });

  it("叠加在底层设置弹窗（SettingsCenter）之上打开并关闭时，不关闭底层设置弹窗", () => {
    function StackedHarness() {
      const [settingsOpen, setSettingsOpen] = useState(true);
      const [helpOpen, setHelpOpen] = useState(false);
      return (
        <>
          <Modal
            open={settingsOpen}
            onOpenChange={setSettingsOpen}
            title="设置"
            size="xl"
          >
            <div data-testid="underlying-settings-body">
              <button type="button" onClick={() => setHelpOpen(true)}>
                打开记忆帮助
              </button>
            </div>
          </Modal>
          <FeatureHelpModal
            open={helpOpen}
            topicId={PRODUCT_CAPABILITIES.memory.id}
            onOpenChange={setHelpOpen}
          />
        </>
      );
    }

    render(<StackedHarness />);
    expect(screen.getByTestId("underlying-settings-body")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "打开记忆帮助" }));
    expect(screen.getByTestId("feature-help-modal")).toBeInTheDocument();
    expect(screen.getByTestId("underlying-settings-body")).toBeInTheDocument();

    // 关闭帮助弹窗后，底层设置弹窗仍然保持打开
    fireEvent.click(screen.getByRole("button", { name: "我知道了" }));
    expect(screen.queryByTestId("feature-help-modal")).not.toBeInTheDocument();
    expect(screen.getByTestId("underlying-settings-body")).toBeInTheDocument();
  });
});
