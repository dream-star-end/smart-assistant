import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";
import { BRAND } from "../lib/brand";
import {
  WechatAboutCard,
  WechatLandingFooterCard,
  WechatSidebarPopover,
} from "./WechatFollowCard";

afterEach(cleanup);

describe("WechatFollowCard 官方微信公众号关注入口", () => {
  test("落地页页脚卡片展示公众号名称与本地静态二维码", () => {
    render(<WechatLandingFooterCard info={BRAND.wechatMp} />);
    expect(screen.getByTestId("landing-wechat-follow")).toBeInTheDocument();
    expect(screen.getByText(BRAND.wechatMp.name)).toBeInTheDocument();
    const img = screen.getByAltText(`${BRAND.wechatMp.name}微信公众号二维码`);
    expect(img).toHaveAttribute("src", BRAND.wechatMp.qrSrc);
  });

  test("侧栏底部关注按钮默认不展开浮层，点击后弹出扫码卡并可再次关闭", () => {
    render(<WechatSidebarPopover info={BRAND.wechatMp} />);
    const trigger = screen.getByTestId("sidebar-wechat-btn");
    expect(screen.queryByTestId("sidebar-wechat-popover")).toBeNull();

    fireEvent.click(trigger);
    expect(screen.getByTestId("sidebar-wechat-popover")).toBeInTheDocument();
    expect(screen.getByText(BRAND.wechatMp.name)).toBeInTheDocument();
    const img = screen.getByAltText(`${BRAND.wechatMp.name}微信公众号二维码`);
    expect(img).toHaveAttribute("src", BRAND.wechatMp.qrSrc);

    fireEvent.click(trigger);
    expect(screen.queryByTestId("sidebar-wechat-popover")).toBeNull();
  });

  test("设置关于页卡片完整展示公众号二维码与引导说明", () => {
    render(<WechatAboutCard info={BRAND.wechatMp} />);
    expect(screen.getByTestId("about-wechat-follow")).toBeInTheDocument();
    expect(screen.getByText("官方微信公众号")).toBeInTheDocument();
    expect(screen.getByText(BRAND.wechatMp.name)).toBeInTheDocument();
    const img = screen.getByAltText(`${BRAND.wechatMp.name}微信公众号二维码`);
    expect(img).toHaveAttribute("src", BRAND.wechatMp.qrSrc);
  });
});
