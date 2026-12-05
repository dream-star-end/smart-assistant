import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createMemoryAuthSession } from "../lib/authSession";
import { api } from "../lib/api";
import { remoteMcpApi } from "../lib/remoteMcpApi";
import {
  type ActivePluginSummary,
  aggregateActivePlugins,
  clearActivePluginsCache,
  notifyActivePluginsChanged,
  useActivePluginsList,
} from "./useActivePluginsList";

vi.mock("../lib/api", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../lib/api")>();
  return {
    ...orig,
    fetchJsonWithCredentials: vi.fn(),
    api: {
      ...orig.api,
      getConnectors: vi.fn(),
      getDeclarativeManagement: vi.fn(),
      getPluginManagement: vi.fn(),
      getLocalPlugins: vi.fn(),
      getPreferences: vi.fn(),
    },
  };
});

import { fetchJsonWithCredentials } from "../lib/api";

const mockedFetchJson = vi.mocked(fetchJsonWithCredentials);
const mockedGetConnectors = vi.mocked(api.getConnectors);
const mockedGetDeclMgmt = vi.mocked(api.getDeclarativeManagement);
const mockedGetPluginMgmt = vi.mocked(api.getPluginManagement);
const mockedGetLocalPlugins = vi.mocked(api.getLocalPlugins);
const mockedGetPreferences = vi.mocked(api.getPreferences);

describe("aggregateActivePlugins", () => {
  test("aggregates enabled Remote MCPs, declarative/v1 connectors with real health/token status, runtime & local plugins, and excludes disabled entries", () => {
    const now = Date.parse("2026-12-05T12:00:00.000Z");
    const items = aggregateActivePlugins(
      {
        remoteMcpServers: [
          {
            id: "s1",
            name: "高德地图",
            slug: "amap-maps",
            url: "https://mcp.amap.com/mcp",
            transport: "streamable-http",
            authType: "none",
            hasCredentials: true,
            headerKeys: [],
            enabled: true,
            tools: [{ name: "maps_geo", description: "Geo" }],
            toolCount: 12,
            lastProbedAt: "2026-12-05T10:00:00.000Z",
            lastProbeError: null,
            createdAt: "2026-12-05T00:00:00.000Z",
            updatedAt: "2026-12-05T00:00:00.000Z",
          },
          {
            id: "s2",
            name: "异常搜索",
            slug: "broken-mcp",
            url: "https://broken.example.com/mcp",
            transport: "sse",
            authType: "bearer",
            hasCredentials: true,
            headerKeys: ["Authorization"],
            enabled: true,
            tools: [],
            toolCount: 0,
            lastProbedAt: "2026-12-05T10:00:00.000Z",
            lastProbeError: "HTTP 401",
            createdAt: "2026-12-05T00:00:00.000Z",
            updatedAt: "2026-12-05T00:00:00.000Z",
          },
          {
            id: "s3",
            name: "已停用 MCP",
            slug: "disabled-mcp",
            url: "https://disabled.example.com/mcp",
            transport: "streamable-http",
            authType: "none",
            hasCredentials: false,
            headerKeys: [],
            enabled: false,
            tools: [{ name: "t", description: "t" }],
            toolCount: 1,
            lastProbedAt: "2026-12-05T10:00:00.000Z",
            lastProbeError: null,
            createdAt: "2026-12-05T00:00:00.000Z",
            updatedAt: "2026-12-05T00:00:00.000Z",
          },
        ],
        declarative: {
          connectors: [
            {
              slug: "linear",
              label: "Linear",
              description: "Issues",
              installation: "marketplace",
              official: false,
              available: true,
              canBind: true,
              listingState: "active",
              installedVersion: "1.0.0",
              installedVersionId: "1",
              latestVersion: "1.0.0",
              latestVersionId: "1",
              updateAvailable: false,
              connectionCount: 1,
              contract: {
                versionId: 1,
                slug: "linear",
                label: "Linear",
                description: "Issues",
                authMode: "oauth2-auth-code",
                requiredBindSources: [],
                actions: [
                  { id: "list", effect: "read" },
                  { id: "create", effect: "write" },
                ],
              },
            },
          ],
          connections: [
            {
              id: "dc1",
              slug: "linear",
              displayName: "Team Linear",
              status: "active",
              lastErrorCode: null,
              tokenExpiresAt: "2026-12-05T11:00:00.000Z", // expired -> degraded
              createdAt: "2026-12-01T00:00:00.000Z",
            },
          ],
        },
        v1: {
          providers: [
            { id: "github", label: "GitHub", description: "Code", authKind: "oauth2_byoa", formFields: [] },
            { id: "webdav", label: "WebDAV", description: "Files", authKind: "basic_form", formFields: [] },
          ],
          connections: [
            {
              id: "github",
              provider: "github",
              displayName: "My GitHub",
              accountHint: "@octo",
              status: "active",
              lastErrorCode: null,
              createdAt: "2026-12-01T00:00:00.000Z",
            },
            {
              id: "c2",
              provider: "webdav",
              displayName: "Disabled Drive",
              accountHint: "dav",
              status: "active",
              lastErrorCode: null,
              createdAt: "2026-12-01T00:00:00.000Z",
            },
          ],
        },
        runtime: {
          catalog: [
            {
              versionId: "9",
              slug: "weibo",
              pluginType: "managed-browser",
              label: "微博",
              description: "微博助手",
              accountMode: "required",
              actions: [{ id: "feed", description: "Feed", readOnly: true }],
              installed: true,
              installedVersion: "1.0.0",
              latestVersionId: "9",
              latestVersion: "1.0.0",
              installedCurrent: true,
              updateAvailable: false,
              available: true,
            },
          ],
          accounts: [
            {
              id: "a1",
              provider: "weibo",
              pluginType: "managed-browser",
              displayName: "微博主号",
              accountHint: "@wb",
              status: "active",
              actions: [{ id: "feed", description: "Feed", readOnly: true }],
              versionId: "9",
              executable: true,
              writeControl: null,
            },
          ],
        },
        local: [],
        preferences: { prefs: { disabled_plugins: ["webdav"] } },
      },
      now,
    );

    expect(items).toEqual<ActivePluginSummary[]>([
      { id: "mcp:amap-maps", name: "高德地图", kind: "mcp", status: "active", toolCount: 12 },
      { id: "mcp:broken-mcp", name: "异常搜索", kind: "mcp", status: "error", toolCount: 0 },
      { id: "connector:github", name: "GitHub", kind: "connector", status: "active" },
      { id: "connector:linear", name: "Linear", kind: "connector", status: "degraded", toolCount: 2 },
      { id: "plugin:weibo", name: "微博", kind: "plugin", status: "active", toolCount: 1 },
    ]);
  });
});

describe("useActivePluginsList", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearActivePluginsCache();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  test("does not fetch when enabled=false and returns empty list", () => {
    const { result } = renderHook(() => useActivePluginsList(false));
    expect(result.current.plugins).toEqual([]);
    expect(result.current.loading).toBe(false);
    expect(mockedFetchJson).not.toHaveBeenCalled();
  });

  test("supports zero/one-arg signature using fetchJsonWithCredentials, caches results, and refreshes on demand", async () => {
    let mcpVersion = 1;
    mockedFetchJson.mockImplementation(async (url: string) => {
      if (url === "/api/mcp/servers") {
        return {
          servers: [
            {
              id: `srv-${mcpVersion}`,
              name: mcpVersion === 1 ? "高德地图" : "高德地图 v2",
              slug: "amap-maps",
              url: "https://mcp.amap.com/mcp",
              transport: "streamable-http",
              authType: "none",
              hasCredentials: true,
              headerKeys: [],
              enabled: true,
              tools: [],
              toolCount: 8,
              lastProbedAt: "2026-12-05T10:00:00.000Z",
              lastProbeError: null,
              createdAt: "2026-12-05T00:00:00.000Z",
              updatedAt: "2026-12-05T00:00:00.000Z",
            },
          ],
        };
      }
      if (url === "/api/connectors") return { providers: [], connections: [] };
      if (url === "/api/connectors/declarative/management") return { connectors: [], connections: [] };
      if (url === "/api/plugins/management") return { catalog: [], accounts: [] };
      if (url === "/api/plugins/local") return { plugins: [] };
      if (url === "/api/me/preferences") return { prefs: {} };
      return {};
    });

    const { result, unmount } = renderHook(() => useActivePluginsList(true));
    await waitFor(() => expect(result.current.plugins).toHaveLength(1));
    expect(result.current.plugins[0]).toEqual({
      id: "mcp:amap-maps",
      name: "高德地图",
      kind: "mcp",
      status: "active",
      toolCount: 8,
    });
    const callsAfterFirstMount = mockedFetchJson.mock.calls.length;
    unmount();

    // Second mount hits TTL cache without issuing new network calls
    const second = renderHook(() => useActivePluginsList(true));
    expect(second.result.current.plugins).toHaveLength(1);
    expect(mockedFetchJson.mock.calls.length).toBe(callsAfterFirstMount);

    // refresh() bypasses cache and pulls fresh data
    mcpVersion = 2;
    act(() => {
      second.result.current.refresh();
    });
    await waitFor(() => expect(second.result.current.plugins[0]?.name).toBe("高德地图 v2"));

    // notifyActivePluginsChanged() automatically triggers refresh
    mcpVersion = 3;
    act(() => {
      notifyActivePluginsChanged();
    });
    await waitFor(() => expect(mockedFetchJson.mock.calls.length).toBeGreaterThan(callsAfterFirstMount + 6));
  });

  test("works with AuthSession and degrades safely when partial or all sources fail", async () => {
    const auth = createMemoryAuthSession(() => {}, "jwt-tok");
    const mcpSpy = vi.spyOn(remoteMcpApi, "listServers").mockResolvedValue({
      servers: [
        {
          id: "s-bocha",
          name: "博查搜索",
          slug: "bocha-search",
          url: "https://mcp.bochaai.com/mcp",
          transport: "streamable-http",
          authType: "bearer",
          hasCredentials: true,
          headerKeys: ["Authorization"],
          enabled: true,
          tools: [],
          toolCount: 3,
          lastProbedAt: "2026-12-05T10:00:00.000Z",
          lastProbeError: null,
          createdAt: "2026-12-05T00:00:00.000Z",
          updatedAt: "2026-12-05T00:00:00.000Z",
        },
      ],
    });
    mockedGetConnectors.mockRejectedValue(new Error("network blip"));
    mockedGetDeclMgmt.mockRejectedValue(new Error("502"));
    mockedGetPluginMgmt.mockResolvedValue({ catalog: [], accounts: [] });
    mockedGetLocalPlugins.mockResolvedValue({ plugins: [] });
    mockedGetPreferences.mockResolvedValue({ prefs: {} });

    const { result } = renderHook(() => useActivePluginsList(true, auth));
    await waitFor(() => expect(result.current.plugins).toHaveLength(1));
    expect(result.current.plugins[0]?.id).toBe("mcp:bocha-search");

    // Total outage degrades safely to empty array without crashing
    mcpSpy.mockRejectedValue(new Error("offline"));
    mockedGetPluginMgmt.mockRejectedValue(new Error("offline"));
    mockedGetLocalPlugins.mockRejectedValue(new Error("offline"));
    mockedGetPreferences.mockRejectedValue(new Error("offline"));

    const auth2 = createMemoryAuthSession(() => {}, "jwt-tok-2");
    const failed = renderHook(() => useActivePluginsList(true, auth2));
    await waitFor(() => expect(failed.result.current.loading).toBe(false));
    expect(failed.result.current.plugins).toEqual([]);
  });
});
