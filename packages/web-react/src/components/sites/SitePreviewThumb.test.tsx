import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { UserSiteItem } from "../../lib/types";
import { resolveSitePreviewKind, SitePreviewThumb } from "./SitePreviewThumb";

const BASE_SITE: UserSiteItem = {
  id: "site-1",
  slug: "demo-static",
  url: "https://demo-static.example.com",
  customDomain: null,
  customDomainStatus: "none",
  customDomainTxtName: null,
  customDomainTxtValue: null,
  originSessionId: null,
  hasServerApi: false,
  title: "静态展示站",
  visibility: "public",
  spaMode: false,
  fileCount: 3,
  sizeBytes: 4096,
  contentSha256: "b".repeat(64),
  edgeRevision: 1,
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-21T00:00:00.000Z",
  lastPublishedAt: "2026-10-21T00:00:00.000Z",
};

afterEach(() => {
  cleanup();
});

describe("SitePreviewThumb", () => {
  test("classifies fullstack / spa / static site preview kinds", () => {
    expect(resolveSitePreviewKind({ hasServerApi: true, spaMode: false })).toBe("fullstack");
    expect(resolveSitePreviewKind({ hasServerApi: false, spaMode: true })).toBe("spa");
    expect(resolveSitePreviewKind({ hasServerApi: false, spaMode: false })).toBe("static");
  });

  test("keeps quick actions visible on touch devices, uses unified 网站 terminology, and fires callbacks", () => {
    const onVisit = vi.fn();
    const onCopyUrl = vi.fn();
    const onManage = vi.fn();

    render(
      <SitePreviewThumb
        site={BASE_SITE}
        baseDomain="example.com"
        onVisit={onVisit}
        onCopyUrl={onCopyUrl}
        onManage={onManage}
      />,
    );

    expect(screen.getByText("静态网站")).toBeInTheDocument();
    const actions = screen.getByTestId("site-thumb-actions");
    expect(actions.className).toContain("[@media(hover:none)]:opacity-100");

    fireEvent.click(screen.getByRole("button", { name: "访问网站" }));
    expect(onVisit).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "复制链接" }));
    expect(onCopyUrl).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "管理详情" }));
    expect(onManage).toHaveBeenCalledTimes(1);
  });

  test("hides 访问网站 for disabled sites and shows 已复制 state when copied=true", () => {
    render(
      <SitePreviewThumb
        site={{ ...BASE_SITE, visibility: "disabled" }}
        baseDomain="example.com"
        copied
        onVisit={vi.fn()}
        onCopyUrl={vi.fn()}
        onManage={vi.fn()}
      />,
    );

    expect(screen.queryByRole("button", { name: "访问网站" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "已复制" })).toBeInTheDocument();
  });
});
