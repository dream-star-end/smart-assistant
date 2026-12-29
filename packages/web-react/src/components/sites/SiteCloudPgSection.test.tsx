import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { setDeveloperModeEnabled } from "../../lib/developerMode";
import type { SitePgDatabaseInfo, SitePgOverview, SitePgTierSpec } from "../../lib/sitesApi";
import { consumeSubscribeIntent, resetSubscribeUiState } from "../../lib/subscribeIntent";
import type { AuthSession } from "../../lib/types";
import { ToastProvider } from "../ui";
import { SiteCloudPgSection } from "./SiteCloudPgSection";

const AUTH: AuthSession = {
  snapshot: () => ({
    token: "tok-pg-test",
    epoch: 1,
    user: {
      id: "1",
      email: "owner@example.com",
      emailVerified: true,
      role: "user",
      displayName: "Owner",
      avatarUrl: null,
      credits: "500",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  }),
  getAccessGeneration: () => 1,
  subscribeAccessGeneration: () => () => {},
  beginIdentity: () => 1,
  commitToken: () => true,
  expire: () => true,
};

const TIERS: SitePgTierSpec[] = [
  { planCode: "lite", label: "Lite", maxBytes: 500 * 1024 * 1024, quotaLabel: "500 MiB" },
  { planCode: "pro", label: "Pro", maxBytes: 1024 * 1024 * 1024, quotaLabel: "1 GiB" },
  { planCode: "max", label: "Max", maxBytes: 2 * 1024 * 1024 * 1024, quotaLabel: "2 GiB" },
  { planCode: "ultra", label: "Ultra", maxBytes: 5 * 1024 * 1024 * 1024, quotaLabel: "5 GiB" },
];

function makeDb(overrides: Partial<SitePgDatabaseInfo> = {}): SitePgDatabaseInfo {
  return {
    siteId: "site-pg-1",
    hostId: "host-1",
    hostName: "pg-sg-01",
    hostRegion: "ap-sg",
    siteKey: "booking_app",
    dbName: "site_booking_app",
    roleName: "role_booking_app",
    maxBytes: 1024 * 1024 * 1024,
    sizeBytes: 12 * 1024 * 1024,
    status: "active",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function okJson(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "application/json" },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

describe("SiteCloudPgSection", () => {
  beforeEach(() => {
    setDeveloperModeEnabled(false);
    resetSubscribeUiState();
  });

  afterEach(() => {
    setDeveloperModeEnabled(false);
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetSubscribeUiState();
  });

  function renderSection(props?: {
    isOwner?: boolean;
    onAskAgent?: (prompt: string) => void;
    forceDeveloperView?: boolean;
  }) {
    return render(
      <ToastProvider>
        <SiteCloudPgSection
          auth={AUTH}
          slug="booking-app"
          isOwner={props?.isOwner ?? true}
          onAskAgent={props?.onAskAgent}
          forceDeveloperView={props?.forceDeveloperView}
        />
      </ToastProvider>,
    );
  }

  test("free tier displays 4 tier quotas, hides direct provision button, and dispatches clarvy:open-settings upgrade intent", async () => {
    const overview: SitePgOverview = {
      poolAvailable: true,
      provisioned: false,
      database: null,
      entitlement: {
        eligible: false,
        planCode: "free",
        tierKey: "free",
        planName: "免费版",
        maxBytes: 0,
        quotaLabel: "0",
        isAdmin: false,
        tiers: TIERS,
      },
      canSyncQuota: false,
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/sites/booking-app/pg") return okJson(overview);
      return okJson({ error: { message: "not found" } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const settingsEvents: Array<Record<string, unknown>> = [];
    const onSettings = (e: Event) => {
      settingsEvents.push((e as CustomEvent).detail as Record<string, unknown>);
      e.preventDefault();
    };
    window.addEventListener("clarvy:open-settings", onSettings);

    renderSection({ onAskAgent: vi.fn() });

    expect(await screen.findByText("500 MiB")).toBeInTheDocument();
    expect(screen.getByText("1 GiB")).toBeInTheDocument();
    expect(screen.getByText("2 GiB")).toBeInTheDocument();
    expect(screen.getByText("5 GiB")).toBeInTheDocument();

    expect(screen.queryByRole("button", { name: /一键开通云端/ })).not.toBeInTheDocument();
    expect(screen.getByText(/当前为免费版（默认自带 200 MiB 基础存储）/)).toBeInTheDocument();
    expect(screen.queryByText(/PostgreSQL 16/)).not.toBeInTheDocument();

    const upgradeBtn = screen.getByRole("button", { name: /仅会员可用 · 升级 Lite 起/ });
    fireEvent.click(upgradeBtn);
    expect(consumeSubscribeIntent()).toBe("lite");
    expect(settingsEvents).toEqual([{ section: "account", action: "upgrade", planCode: "lite" }]);
    expect(await screen.findByText(/已为你预选 Lite 套餐/)).toBeInTheDocument();

    window.removeEventListener("clarvy:open-settings", onSettings);
  });

  test("Pro member in non-developer mode hides PG node/SQL/CLI jargon; developer mode reveals technical details", async () => {
    const proEntitlement = {
      eligible: true,
      planCode: "pro",
      tierKey: "pro" as const,
      planName: "Pro",
      maxBytes: 1024 * 1024 * 1024,
      quotaLabel: "1 GiB",
      sharedUsage: { usedBytes: 268435456, remainingBytes: 805306368, siteCount: 2 },
      isAdmin: false,
      tiers: TIERS,
    };
    const overview: SitePgOverview = {
      poolAvailable: true,
      provisioned: false,
      database: null,
      entitlement: proEntitlement,
      canSyncQuota: false,
    };
    const provisionedDb = makeDb({ maxBytes: 1024 * 1024 * 1024, sizeBytes: 0 });
    const provisionCalls: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/sites/booking-app/pg" && method === "GET") return okJson(overview);
      if (url === "/api/sites/booking-app/pg/provision" && method === "POST") {
        provisionCalls.push(url);
        return okJson({ database: provisionedDb, entitlement: proEntitlement });
      }
      return okJson({ error: { message: "not found" } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    // 1. 普通用户模式：隐藏节点/库名/ctx.pg.query/oc-site pg
    renderSection();
    const normalProvisionBtn = await screen.findByRole("button", { name: /一键开通云端存储/ });
    expect(screen.getByText("当前档位")).toBeInTheDocument();
    const proCard = screen.getByText("当前档位").closest("[data-current-tier]");
    expect(proCard).toHaveAttribute("data-current-tier", "true");
    expect(proCard).toHaveTextContent("Pro");

    fireEvent.click(normalProvisionBtn);
    await waitFor(() => expect(provisionCalls).toHaveLength(1));
    expect(await screen.findByText("已开通")).toBeInTheDocument();
    expect(screen.getByText("0 B")).toBeInTheDocument();
    expect(screen.getByText("运行正常")).toBeInTheDocument();
    expect(screen.queryByText("pg-sg-01 (ap-sg)")).not.toBeInTheDocument();
    expect(screen.queryByText(/ctx\.pg\.query/)).not.toBeInTheDocument();
    expect(screen.queryByText(/oc-site pg/)).not.toBeInTheDocument();

    // 2. 切换开发者模式后展示完整技术细节
    cleanup();
    setDeveloperModeEnabled(true);
    renderSection();
    const devProvisionBtn = await screen.findByRole("button", { name: /一键开通云端 PG/ });
    fireEvent.click(devProvisionBtn);
    expect(await screen.findByText("pg-sg-01 (ap-sg)")).toBeInTheDocument();
    expect(screen.getByText("账户共享用量：256 MiB / 1 GiB")).toBeInTheDocument();
    expect(screen.getByText(/2 个站点共用 · 剩余 768 MiB/)).toBeInTheDocument();
    expect(screen.getByText(/oc-site pg/)).toBeInTheDocument();
  });

  test("destroying provisioned cloud DB requires typing exact site slug confirmation", async () => {
    const overview: SitePgOverview = {
      poolAvailable: true,
      provisioned: true,
      database: makeDb(),
      entitlement: {
        eligible: true,
        planCode: "pro",
        tierKey: "pro",
        planName: "Pro",
        maxBytes: 1024 * 1024 * 1024,
        quotaLabel: "1 GiB",
        isAdmin: false,
        tiers: TIERS,
      },
      canSyncQuota: false,
    };
    const deleteCalls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/sites/booking-app/pg" && method === "GET") return okJson(overview);
      if (url === "/api/sites/booking-app/pg" && method === "DELETE") {
        deleteCalls.push(url);
        return okJson({ ok: true });
      }
      return okJson({ error: { message: "not found" } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    renderSection();
    fireEvent.click(await screen.findByRole("button", { name: /销毁云端存储/ }));
    expect(await screen.findByTestId("site-cloud-pg-destroy-modal")).toBeInTheDocument();

    const confirmBtn = screen.getByRole("button", { name: "确认永久销毁" });
    expect(confirmBtn).toBeDisabled();

    const slugInput = screen.getByLabelText("确认销毁云端库的站点标识");
    fireEvent.change(slugInput, { target: { value: "wrong-slug" } });
    expect(confirmBtn).toBeDisabled();

    fireEvent.change(slugInput, { target: { value: "booking-app" } });
    expect(confirmBtn).toBeEnabled();
    fireEvent.click(confirmBtn);

    await waitFor(() => expect(deleteCalls).toHaveLength(1));
  });

  test("existing sites can exhaust the shared quota before this site is provisioned", async () => {
    const total = 1024 * 1024 * 1024;
    const overview: SitePgOverview = {
      poolAvailable: true, provisioned: false, database: null,
      entitlement: {
        eligible: true, planCode: "pro", tierKey: "pro", planName: "Pro", maxBytes: total,
        quotaLabel: "1 GiB", isAdmin: false, tiers: TIERS,
        sharedUsage: { usedBytes: total, remainingBytes: 0, siteCount: 3 },
      },
    };
    vi.stubGlobal("fetch", vi.fn(async () => okJson(overview)));
    renderSection();
    expect(await screen.findByRole("button", { name: /一键开通云端存储/ })).toBeDisabled();
    expect(screen.getByText(/3 个站点共用 · 剩余 0 B/)).toBeInTheDocument();
  });

  test("provisioned database with upgraded plan shows sync quota banner & button and updates quota on click", async () => {
    const maxEntitlement = {
      eligible: true,
      planCode: "max",
      tierKey: "max" as const,
      planName: "Max",
      maxBytes: 2 * 1024 * 1024 * 1024,
      quotaLabel: "2 GiB",
      isAdmin: false,
      tiers: TIERS,
    };
    const liteDb = makeDb({ maxBytes: 500 * 1024 * 1024, sizeBytes: 120 * 1024 * 1024 });
    const upgradedDb = makeDb({ maxBytes: 2 * 1024 * 1024 * 1024, sizeBytes: 120 * 1024 * 1024 });
    const overview: SitePgOverview = {
      poolAvailable: true,
      provisioned: true,
      database: liteDb,
      entitlement: maxEntitlement,
      canSyncQuota: true,
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/api/sites/booking-app/pg" && method === "GET") return okJson(overview);
      if (url === "/api/sites/booking-app/pg/provision" && method === "POST") {
        return okJson({
          database: upgradedDb,
          entitlement: maxEntitlement,
          quotaUpgraded: true,
        });
      }
      return okJson({ error: { message: "not found" } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    renderSection();

    const syncBtn = await screen.findByRole("button", { name: /扩容至 2 GiB/ });
    expect(syncBtn).toBeInTheDocument();
    expect(
      screen.getByText(/你的会员等级已升级至 Max，可将当前存储上限从 500 MiB 升级至 2 GiB/),
    ).toBeInTheDocument();
    expect(screen.getByText("120 MiB")).toBeInTheDocument();

    fireEvent.click(syncBtn);

    expect(await screen.findByText("120 MiB")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /扩容至 2 GiB/ })).not.toBeInTheDocument(),
    );
  });

  test("clicking 让 AI 帮我开通 invokes onAskAgent with current slug", async () => {
    const overview: SitePgOverview = {
      poolAvailable: true,
      provisioned: false,
      database: null,
      entitlement: {
        eligible: true,
        planCode: "lite",
        tierKey: "lite",
        planName: "Lite",
        maxBytes: 500 * 1024 * 1024,
        quotaLabel: "500 MiB",
        isAdmin: false,
        tiers: TIERS,
      },
      canSyncQuota: false,
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/sites/booking-app/pg") return okJson(overview);
      return okJson({ error: { message: "not found" } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const onAskAgent = vi.fn();
    renderSection({ onAskAgent });

    const askBtn = await screen.findByRole("button", { name: /让 AI 帮我开通/ });
    fireEvent.click(askBtn);

    expect(onAskAgent).toHaveBeenCalledTimes(1);
    expect(onAskAgent).toHaveBeenCalledWith(
      "请帮我给站点 booking-app 开通云端 PostgreSQL 数据库，并说明如何在后端使用 ctx.pg 读写数据。",
    );
  });
});
