import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { AuthSession, UserSiteItem } from "../../lib/types";
import { ToastProvider } from "../ui";
import { SiteDetailView } from "./SiteDetailView";
import { SitePreviewThumb, resolveSitePreviewKind } from "./SitePreviewThumb";

const AUTH: AuthSession = {
  snapshot: () => ({
    token: "tok-thumb-test",
    epoch: 1,
    user: {
      id: "1",
      email: "user@example.com",
      emailVerified: true,
      role: "user",
      displayName: "Tester",
      avatarUrl: null,
      credits: "100",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  }),
  getAccessGeneration: () => 1,
  subscribeAccessGeneration: () => () => {},
  beginIdentity: () => 1,
  commitToken: () => true,
  expire: () => true,
};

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

function makeWebpResponse(label = "cover", status = 200, revalidating = false) {
  const bytes = new Blob([`WEBP-${label}`], { type: "image/webp" });
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase();
        if (lower === "content-type") return "image/webp";
        if (lower === "etag") return `"etag-${label}"`;
        if (lower === "x-thumbnail-revalidating") return revalidating ? "1" : null;
        return null;
      },
    },
    blob: async () => bytes,
    arrayBuffer: async () => bytes.arrayBuffer(),
  };
}

function makeJsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => (name.toLowerCase() === "content-type" ? "application/json" : null),
    },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

let createdObjectUrls: string[] = [];
let revokedObjectUrls: string[] = [];

beforeEach(() => {
  createdObjectUrls = [];
  revokedObjectUrls = [];
  let seq = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
    seq += 1;
    const url = `blob:thumb-${seq}`;
    createdObjectUrls.push(url);
    return url;
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => {
    revokedObjectUrls.push(url);
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("SitePreviewThumb", () => {
  test("classifies fullstack / spa / static site preview kinds", () => {
    expect(resolveSitePreviewKind({ hasServerApi: true, spaMode: false })).toBe("fullstack");
    expect(resolveSitePreviewKind({ hasServerApi: false, spaMode: true })).toBe("spa");
    expect(resolveSitePreviewKind({ hasServerApi: false, spaMode: false })).toBe("static");
  });

  test("hides quick actions on touch devices so covers are unobstructed, omits manual refresh and technical kind badges, and fires callbacks", () => {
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

    expect(screen.getByTestId("site-preview-thumb")).toHaveAttribute("data-site-kind", "static");
    expect(screen.queryByText("静态网站")).not.toBeInTheDocument();
    expect(screen.queryByText("SPA 应用")).not.toBeInTheDocument();
    expect(screen.queryByText("全栈应用")).not.toBeInTheDocument();
    const actions = screen.getByTestId("site-thumb-actions");
    expect(actions.className).not.toContain("[@media(hover:none)]:opacity-100");
    expect(actions.className).toContain("[@media(hover:none)]:hidden");
    expect(screen.queryByTestId("refresh-site-thumbnail-btn")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "刷新封面" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "访问网站" }));
    expect(onVisit).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "复制链接" }));
    expect(onCopyUrl).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "管理" }));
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

  test("lazy-loads real WebP cover via IntersectionObserver, preserves overlays, and revokes ObjectURL on update & unmount", async () => {
    let ioCallback: ((entries: Array<{ isIntersecting: boolean }>) => void) | null = null;
    const disconnectSpy = vi.fn();
    class MockIntersectionObserver {
      constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
        ioCallback = cb;
      }
      observe() {}
      disconnect() {
        disconnectSpy();
      }
      unobserve() {}
    }
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);

    let fetchCount = 0;
    const fetchMock = vi.fn(async () => {
      fetchCount += 1;
      return makeWebpResponse(`v${fetchCount}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { rerender, unmount } = render(
      <SitePreviewThumb
        site={{ ...BASE_SITE, visibility: "password" }}
        baseDomain="example.com"
        auth={AUTH}
        thumbnailVersion={0}
      />,
    );

    // Before entering viewport, no fetch is issued
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId("site-preview-image")).not.toBeInTheDocument();

    // Enter viewport -> triggers fetch and renders real cover beneath password overlay
    act(() => {
      ioCallback?.([{ isIntersecting: true }]);
    });

    const img = await screen.findByTestId("site-preview-image");
    expect(img).toHaveAttribute("src", "blob:thumb-1");
    expect(img.className).toContain("object-cover");
    expect(img.className).toContain("object-top");
    expect(img.className).toContain("opacity-45");
    expect(screen.getByTestId("site-preview-thumb")).toHaveAttribute("data-has-cover", "true");
    expect(screen.queryByText("静态网站")).not.toBeInTheDocument();
    expect(screen.getByText("口令保护")).toBeInTheDocument();
    expect(disconnectSpy).toHaveBeenCalled();

    // Updating thumbnailVersion fetches fresh cover and revokes previous blob URL
    rerender(
      <SitePreviewThumb
        site={{ ...BASE_SITE, visibility: "password" }}
        baseDomain="example.com"
        auth={AUTH}
        thumbnailVersion={1}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("site-preview-image")).toHaveAttribute("src", "blob:thumb-2");
    });
    expect(revokedObjectUrls).toContain("blob:thumb-1");

    // Unmount strictly revokes active blob URL
    unmount();
    expect(revokedObjectUrls).toContain("blob:thumb-2");
  });

  test("retries with exponential backoff (2s -> 3s -> 5s -> 8s, covering 18s) when server returns 202 pending and displays cover once ready", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls < 5) {
        return makeJsonResponse({ status: "pending", revision: 1 }, 202);
      }
      return makeWebpResponse("ready-after-backoff");
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<SitePreviewThumb site={BASE_SITE} baseDomain="example.com" auth={AUTH} />);

    // Attempt 0 -> 202 pending
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("site-preview-image")).not.toBeInTheDocument();

    // Retry 1 after 2s -> 202 pending
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1999);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Retry 2 after 3s -> 202 pending
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Retry 3 after 5s -> 202 pending
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(screen.queryByTestId("site-preview-image")).not.toBeInTheDocument();

    // Retry 4 after 8s (total 18s > 15s backend timeout) -> 200 image/webp
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(screen.getByTestId("site-preview-image")).toHaveAttribute("src", "blob:thumb-1");
  });

  test("falls back seamlessly to wireframe skeleton on 404 and supports compact list mode", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("missing-site")) {
        return makeJsonResponse({ error: { code: "THUMBNAIL_NOT_FOUND" } }, 404);
      }
      return makeWebpResponse("compact-ok");
    });
    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = render(
      <SitePreviewThumb
        site={{ ...BASE_SITE, slug: "missing-site" }}
        baseDomain="example.com"
        auth={AUTH}
      />,
    );

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByTestId("site-preview-image")).not.toBeInTheDocument();
    expect(screen.getByTestId("site-preview-thumb")).toHaveAttribute("data-has-cover", "false");

    // Compact mode renders real image without badges/actions
    rerender(
      <SitePreviewThumb
        site={{ ...BASE_SITE, slug: "compact-site" }}
        baseDomain="example.com"
        auth={AUTH}
        compact
      />,
    );

    const compactImg = await screen.findByTestId("site-preview-image");
    expect(compactImg).toHaveAttribute("src", "blob:thumb-1");
    expect(screen.queryByText("静态网站")).not.toBeInTheDocument();
    expect(screen.queryByTestId("site-thumb-actions")).not.toBeInTheDocument();
  });

  test("auto-revalidates stale cover in background when X-Thumbnail-Revalidating=1 and swaps seamlessly", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return makeWebpResponse("stale-cover", 200, true);
      }
      return makeWebpResponse("fresh-cover", 200, false);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<SitePreviewThumb site={BASE_SITE} baseDomain="example.com" auth={AUTH} />);

    // First response renders stale cover immediately without blocking
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("site-preview-image")).toHaveAttribute("src", "blob:thumb-1");

    // Background revalidation fires after 2s backoff and replaces with fresh cover
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("site-preview-image")).toHaveAttribute("src", "blob:thumb-2");
    expect(revokedObjectUrls).toContain("blob:thumb-1");
  });

  test("SiteDetailView loads cover automatically without exposing manual refresh button", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/sites/demo-static" && method === "GET") {
        return makeJsonResponse({ site: BASE_SITE, envVars: [] }, 200);
      }
      if (url.startsWith("/api/sites/demo-static/thumbnail") && method === "GET") {
        return makeWebpResponse("detail-auto");
      }
      return makeJsonResponse({ error: { message: "not found" } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <ToastProvider>
        <SiteDetailView
          auth={AUTH}
          slug="demo-static"
          initialSite={BASE_SITE}
          baseDomain="example.com"
          onBack={vi.fn()}
          onEditSite={vi.fn()}
          onSiteUpdated={vi.fn()}
          onSiteRenamed={vi.fn()}
          onSiteDeleted={vi.fn()}
        />
      </ToastProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("site-preview-image")).toHaveAttribute("src", "blob:thumb-1");
    });

    expect(screen.queryByTestId("refresh-site-thumbnail-btn")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /刷新封面/ })).not.toBeInTheDocument();
  });
});
