import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ConnectorTokenStatus,
  ConnectorsResponse,
  DeclarativeConnection,
  DeclarativeManagementResponse,
  LocalPlugin,
  PluginManagementResponse,
} from "../lib/connectors";
import type { RemoteMcpServerView } from "../lib/remoteMcpApi";

const TOKEN_EXPIRING_SOON_MS = 24 * 60 * 60 * 1000;

function readEffectiveDisabled(snap: unknown, local: readonly LocalPlugin[] | null | undefined): Set<string> {
  const out = new Set<string>();
  if (snap && typeof snap === "object") {
    const obj = snap as Record<string, unknown>;
    const prefs = (obj.prefs && typeof obj.prefs === "object" ? obj.prefs : obj) as Record<string, unknown>;
    if (Array.isArray(prefs.disabled_plugins)) {
      for (const item of prefs.disabled_plugins) {
        if (typeof item === "string") out.add(item);
      }
    }
  }
  for (const item of local ?? []) {
    if (item.enabled === false) out.add(item.name);
  }
  return out;
}

function readTokenStatus(
  conn: Pick<DeclarativeConnection, "tokenStatus" | "tokenExpiresAt">,
  nowMs: number,
): ConnectorTokenStatus {
  if (conn.tokenStatus) return conn.tokenStatus;
  if (!conn.tokenExpiresAt) return "unknown";
  const ts = Date.parse(conn.tokenExpiresAt);
  if (!Number.isFinite(ts)) return "unknown";
  const remaining = ts - nowMs;
  if (remaining <= 0) return "expired";
  if (remaining <= TOKEN_EXPIRING_SOON_MS) return "expiring_soon";
  return "valid";
}
import type { AuthSession } from "../lib/types";

export interface ActivePluginSummary {
  id: string;
  name: string;
  kind: "mcp" | "connector" | "plugin";
  status: "active" | "degraded" | "error";
  toolCount?: number;
}

export type ActivePluginsAuthInput = AuthSession | Record<string, string> | null | undefined;

export const ACTIVE_PLUGINS_CHANGED_EVENT = "oc:active-plugins-changed";
const CACHE_TTL_MS = 30_000;

interface ActivePluginsSources {
  remoteMcpServers?: readonly RemoteMcpServerView[] | null;
  v1?: ConnectorsResponse | null;
  declarative?: DeclarativeManagementResponse | null;
  runtime?: PluginManagementResponse | null;
  local?: readonly LocalPlugin[] | null;
  preferences?: unknown;
}

interface CacheEntry {
  epoch: number;
  fetchedAt: number;
  plugins: ActivePluginSummary[];
}

const sessionCache = new WeakMap<AuthSession, CacheEntry>();
const sessionInflight = new WeakMap<AuthSession, { epoch: number; promise: Promise<ActivePluginSummary[] | null> }>();
let ambientCache: { key: string; fetchedAt: number; plugins: ActivePluginSummary[] } | null = null;
let ambientInflight: { key: string; promise: Promise<ActivePluginSummary[] | null> } | null = null;

function isAuthSession(auth: ActivePluginsAuthInput): auth is AuthSession {
  return (
    typeof auth === "object" &&
    auth !== null &&
    "snapshot" in auth &&
    typeof (auth as AuthSession).snapshot === "function"
  );
}

function ambientCacheKey(auth: ActivePluginsAuthInput): string {
  if (!auth || typeof auth !== "object" || isAuthSession(auth)) return "ambient";
  return Object.keys(auth)
    .sort()
    .map((k) => `${k}:${auth[k] ?? ""}`)
    .join("|");
}

/** Notify active-plugin hooks (e.g. Composer '+' menu) that plugin/MCP state changed. */
export function notifyActivePluginsChanged(): void {
  ambientCache = null;
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new CustomEvent(ACTIVE_PLUGINS_CHANGED_EVENT));
  }
}

/** Reset module-level cache (primarily for unit tests). */
export function clearActivePluginsCache(): void {
  ambientCache = null;
  ambientInflight = null;
}

const KIND_ORDER: Record<ActivePluginSummary["kind"], number> = {
  mcp: 0,
  connector: 1,
  plugin: 2,
};

const STATUS_ORDER: Record<ActivePluginSummary["status"], number> = {
  active: 0,
  degraded: 1,
  error: 2,
};

/**
 * Pure aggregation of currently enabled Remote MCP servers, connected API connectors,
 * and active runtime/local plugins into the unified `+` menu summary list.
 */
export function aggregateActivePlugins(
  sources: ActivePluginsSources,
  nowMs: number = Date.now(),
): ActivePluginSummary[] {
  const disabled = readEffectiveDisabled(sources.preferences, sources.local);
  const items: ActivePluginSummary[] = [];
  const seenIds = new Set<string>();

  const pushUnique = (item: ActivePluginSummary) => {
    if (seenIds.has(item.id)) return;
    seenIds.add(item.id);
    items.push(item);
  };

  // 1. Enabled Remote MCP servers (presets + custom)
  for (const srv of sources.remoteMcpServers ?? []) {
    if (!srv || !srv.enabled) continue;
    const slug = (srv.slug || srv.id || "").trim();
    if (!slug) continue;
    const toolCount = typeof srv.toolCount === "number" ? srv.toolCount : Array.isArray(srv.tools) ? srv.tools.length : 0;
    let status: ActivePluginSummary["status"] = "active";
    if (srv.lastProbeError) {
      status = "error";
    } else if (toolCount === 0 && !srv.lastProbedAt) {
      status = "degraded";
    }
    pushUnique({
      id: `mcp:${slug}`,
      name: (srv.name || slug).trim(),
      kind: "mcp",
      status,
      toolCount,
    });
  }

  // 2. Connected Declarative + v1 API connectors (respecting disabled_plugins)
  const connectorMap = new Map<
    string,
    {
      name: string;
      toolCount?: number;
      total: number;
      errors: number;
      warnings: number;
      unavailable: boolean;
    }
  >();

  const declMetaBySlug = new Map(
    (sources.declarative?.connectors ?? []).map((entry) => [entry.slug, entry] as const),
  );
  const v1MetaById = new Map(
    (sources.v1?.providers ?? []).map((provider) => [provider.id, provider] as const),
  );

  for (const conn of sources.declarative?.connections ?? []) {
    if (!conn || disabled.has(conn.slug)) continue;
    const meta = declMetaBySlug.get(conn.slug);
    const prev = connectorMap.get(conn.slug) ?? {
      name: meta?.label || conn.displayName || conn.slug,
      ...(meta?.contract?.actions ? { toolCount: meta.contract.actions.length } : {}),
      total: 0,
      errors: 0,
      warnings: 0,
      unavailable: meta != null && !meta.available,
    };
    prev.total += 1;
    if (conn.status === "error") {
      prev.errors += 1;
    } else {
      const tokenSt = readTokenStatus(conn, nowMs);
      if (tokenSt === "expired" || tokenSt === "expiring_soon") {
        prev.warnings += 1;
      }
    }
    connectorMap.set(conn.slug, prev);
  }

  for (const conn of sources.v1?.connections ?? []) {
    if (!conn || disabled.has(conn.provider)) continue;
    const declMeta = declMetaBySlug.get(conn.provider);
    const v1Meta = v1MetaById.get(conn.provider);
    const prev = connectorMap.get(conn.provider) ?? {
      name: declMeta?.label || v1Meta?.label || conn.displayName || conn.provider,
      ...(declMeta?.contract?.actions ? { toolCount: declMeta.contract.actions.length } : {}),
      total: 0,
      errors: 0,
      warnings: 0,
      unavailable: false,
    };
    prev.total += 1;
    if (conn.status === "error") prev.errors += 1;
    connectorMap.set(conn.provider, prev);
  }

  for (const [slug, info] of connectorMap) {
    if (info.total <= 0) continue;
    let status: ActivePluginSummary["status"] = "active";
    if (info.errors >= info.total) {
      status = "error";
    } else if (info.errors > 0 || info.warnings > 0 || info.unavailable) {
      status = "degraded";
    }
    pushUnique({
      id: `connector:${slug}`,
      name: info.name,
      kind: "connector",
      status,
      ...(info.toolCount !== undefined ? { toolCount: info.toolCount } : {}),
    });
  }

  // 3. Runtime plugins (managed-browser / sandboxed-local)
  const runtimeAccountsBySlug = new Map<string, NonNullable<PluginManagementResponse["accounts"]>>();
  for (const account of sources.runtime?.accounts ?? []) {
    const list = runtimeAccountsBySlug.get(account.provider) ?? [];
    list.push(account);
    runtimeAccountsBySlug.set(account.provider, list);
  }

  for (const plugin of sources.runtime?.catalog ?? []) {
    if (!plugin || disabled.has(plugin.slug)) continue;
    const accounts = runtimeAccountsBySlug.get(plugin.slug) ?? [];
    const activeNoAccount =
      plugin.accountMode === "none" && plugin.installedCurrent && plugin.available;
    if (accounts.length === 0 && !activeNoAccount) continue;
    let status: ActivePluginSummary["status"] = "active";
    if (accounts.length > 0) {
      const brokenCount = accounts.filter((a) => a.status === "error" || !a.executable).length;
      if (brokenCount >= accounts.length) status = "error";
      else if (brokenCount > 0 || !plugin.available) status = "degraded";
    } else if (!plugin.available) {
      status = "degraded";
    }
    pushUnique({
      id: `plugin:${plugin.slug}`,
      name: plugin.label || plugin.slug,
      kind: "plugin",
      status,
      ...(Array.isArray(plugin.actions) ? { toolCount: plugin.actions.length } : {}),
    });
  }

  // 4. Local baseline plugins enabled for this user
  for (const local of sources.local ?? []) {
    if (!local || local.enabled === false || disabled.has(local.name)) continue;
    pushUnique({
      id: `plugin:${local.name}`,
      name: local.displayName || local.name,
      kind: "plugin",
      status: "active",
    });
  }

  return items.sort(
    (a, b) =>
      KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
      STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
      a.name.localeCompare(b.name, "zh-CN"),
  );
}

async function fetchActivePluginsRaw(
  auth: ActivePluginsAuthInput,
): Promise<ActivePluginSummary[] | null> {
  const [{ api, fetchJsonWithCredentials }, { remoteMcpApi }] = await Promise.all([
    import("../lib/api"),
    import("../lib/remoteMcpApi"),
  ]);
  const staticHeaders =
    auth && typeof auth === "object" && !isAuthSession(auth) ? auth : undefined;

  const [mcpRes, v1Res, declRes, runtimeRes, localRes, prefsRes] = await Promise.allSettled([
    isAuthSession(auth)
      ? remoteMcpApi.listServers(auth)
      : fetchJsonWithCredentials<{ servers?: RemoteMcpServerView[] }>("/api/mcp/servers", staticHeaders),
    isAuthSession(auth)
      ? api.getConnectors(auth)
      : fetchJsonWithCredentials<ConnectorsResponse>("/api/connectors", staticHeaders),
    isAuthSession(auth)
      ? api.getDeclarativeManagement(auth)
      : fetchJsonWithCredentials<DeclarativeManagementResponse>(
          "/api/connectors/declarative/management",
          staticHeaders,
        ),
    isAuthSession(auth)
      ? api.getPluginManagement(auth)
      : fetchJsonWithCredentials<PluginManagementResponse>("/api/plugins/management", staticHeaders),
    isAuthSession(auth)
      ? api.getLocalPlugins(auth)
      : fetchJsonWithCredentials<{ plugins?: LocalPlugin[] }>("/api/plugins/local", staticHeaders),
    isAuthSession(auth)
      ? api.getPreferences(auth)
      : fetchJsonWithCredentials<unknown>("/api/me/preferences", staticHeaders),
  ]);

  const dataSources = [mcpRes, v1Res, declRes, runtimeRes, localRes];
  if (dataSources.every((r) => r.status === "rejected")) {
    return null;
  }

  return aggregateActivePlugins({
    remoteMcpServers:
      mcpRes.status === "fulfilled" && Array.isArray(mcpRes.value?.servers)
        ? mcpRes.value.servers
        : [],
    v1: v1Res.status === "fulfilled" ? v1Res.value : null,
    declarative: declRes.status === "fulfilled" ? declRes.value : null,
    runtime: runtimeRes.status === "fulfilled" ? runtimeRes.value : null,
    local:
      localRes.status === "fulfilled" && Array.isArray(localRes.value?.plugins)
        ? localRes.value.plugins
        : [],
    preferences: prefsRes.status === "fulfilled" ? prefsRes.value : null,
  });
}

function readFreshCache(auth: ActivePluginsAuthInput, nowMs: number): ActivePluginSummary[] | null {
  if (isAuthSession(auth)) {
    const epoch = auth.snapshot().epoch;
    const hit = sessionCache.get(auth);
    if (hit && hit.epoch === epoch && nowMs - hit.fetchedAt < CACHE_TTL_MS) {
      return hit.plugins;
    }
    return null;
  }
  const key = ambientCacheKey(auth);
  if (ambientCache && ambientCache.key === key && nowMs - ambientCache.fetchedAt < CACHE_TTL_MS) {
    return ambientCache.plugins;
  }
  return null;
}

function loadActivePlugins(
  auth: ActivePluginsAuthInput,
  forceRefresh: boolean,
): Promise<ActivePluginSummary[] | null> {
  const nowMs = Date.now();
  if (!forceRefresh) {
    const hit = readFreshCache(auth, nowMs);
    if (hit !== null) return Promise.resolve(hit);
  }

  if (isAuthSession(auth)) {
    const epoch = auth.snapshot().epoch;
    const inflight = sessionInflight.get(auth);
    if (!forceRefresh && inflight && inflight.epoch === epoch) {
      return inflight.promise;
    }
    const promise = fetchActivePluginsRaw(auth).then((plugins) => {
      if (sessionInflight.get(auth)?.promise === promise) {
        sessionInflight.delete(auth);
      }
      if (plugins !== null && auth.snapshot().epoch === epoch) {
        sessionCache.set(auth, { epoch, fetchedAt: Date.now(), plugins });
      }
      return plugins;
    });
    sessionInflight.set(auth, { epoch, promise });
    return promise;
  }

  const key = ambientCacheKey(auth);
  if (!forceRefresh && ambientInflight && ambientInflight.key === key) {
    return ambientInflight.promise;
  }
  const promise = fetchActivePluginsRaw(auth).then((plugins) => {
    if (ambientInflight?.promise === promise) {
      ambientInflight = null;
    }
    if (plugins !== null) {
      ambientCache = { key, fetchedAt: Date.now(), plugins };
    }
    return plugins;
  });
  ambientInflight = { key, promise };
  return promise;
}

/**
 * Aggregates currently enabled Remote MCP servers, connected API connectors, and active plugins
 * for display inside the chat Composer `+` menu.
 *
 * Includes lightweight TTL caching (30s), identity-scoped cache isolation, auto-invalidation on
 * `oc:active-plugins-changed`, and fail-safe degradation to `[]` on network/API errors.
 */
export function useActivePluginsList(
  enabled = true,
  auth?: ActivePluginsAuthInput,
): {
  plugins: ActivePluginSummary[];
  loading: boolean;
  refresh: () => void;
} {
  const epoch = isAuthSession(auth) ? auth.snapshot().epoch : -1;
  const [plugins, setPlugins] = useState<ActivePluginSummary[]>(() => {
    if (!enabled) return [];
    return readFreshCache(auth, Date.now()) ?? [];
  });
  const [loading, setLoading] = useState<boolean>(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const forceNextRef = useRef(false);

  const refresh = useCallback(() => {
    forceNextRef.current = true;
    if (isAuthSession(auth)) {
      sessionCache.delete(auth);
    } else {
      ambientCache = null;
    }
    setReloadNonce((n) => n + 1);
  }, [auth]);

  useEffect(() => {
    if (!enabled) return;
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    const onChanged = () => refresh();
    window.addEventListener(ACTIVE_PLUGINS_CHANGED_EVENT, onChanged);
    return () => {
      window.removeEventListener(ACTIVE_PLUGINS_CHANGED_EVENT, onChanged);
    };
  }, [enabled, refresh]);

  useEffect(() => {
    if (!enabled) {
      setPlugins([]);
      setLoading(false);
      return;
    }
    const force = reloadNonce > 0 && forceNextRef.current;
    forceNextRef.current = false;

    let alive = true;
    const cached = force ? null : readFreshCache(auth, Date.now());
    if (cached !== null) {
      setPlugins(cached);
      setLoading(false);
      return () => {
        alive = false;
      };
    }

    setLoading(true);
    void loadActivePlugins(auth, force)
      .then((next) => {
        if (!alive) return;
        if (isAuthSession(auth) && auth.snapshot().epoch !== epoch) return;
        if (next !== null) {
          setPlugins(next);
        } else if (force) {
          setPlugins((prev) => prev);
        } else {
          setPlugins([]);
        }
      })
      .catch(() => {
        if (alive) setPlugins([]);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });

    return () => {
      alive = false;
    };
  }, [enabled, auth, epoch, reloadNonce]);

  return { plugins, loading, refresh };
}
