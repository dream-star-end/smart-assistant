import {
  Check,
  ChevronDown,
  ChevronUp,
  FileCode2,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  Trash2,
  Wrench,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type RemoteMcpServerView, remoteMcpApi } from "../../../lib/remoteMcpApi";
import {
  REMOTE_MCP_PRESETS,
  REMOTE_MCP_PRESET_CATEGORIES,
  type RemoteMcpPreset,
  type RemoteMcpPresetAuthMode,
  type RemoteMcpPresetCategory,
  findMatchingServerForPreset,
  maskSensitiveRemoteMcpUrl,
  matchesRemoteMcpPresetSearch,
} from "../../../lib/remoteMcpPresets";
import type { AuthSession } from "../../../lib/types";
import { Alert, Badge, Button, Chip, StatusDot, Switch, useConfirm, useToast } from "../../ui";
import { OpenApiImportModal } from "./OpenApiImportModal";
import { RemoteMcpModal } from "./RemoteMcpModal";
import { errText } from "./shared";

export interface RemoteMcpSectionProps {
  auth: AuthSession;
  servers?: RemoteMcpServerView[];
  searchNeedle?: string;
  connectedOnly?: boolean;
  externalAddOpen?: boolean;
  onExternalAddOpenChange?: (open: boolean) => void;
  externalOpenApiOpen?: boolean;
  onExternalOpenApiOpenChange?: (open: boolean) => void;
  externalEditingServerId?: string | null;
  onExternalEditingServerConsumed?: () => void;
  onConnectorPublished?: () => void;
  onServersChange?: (servers: RemoteMcpServerView[]) => void;
}

const AUTH_BADGE_LABEL: Record<RemoteMcpServerView["authType"], string> = {
  none: "无鉴权",
  bearer: "Bearer",
  headers: "Headers",
};

const PRESET_AUTH_LABEL: Record<RemoteMcpPresetAuthMode, string> = {
  none: "免鉴权",
  bearer: "Bearer",
  "query-param": "Query Key",
  headers: "Headers",
};

export function RemoteMcpSection({
  auth,
  servers: controlledServers,
  searchNeedle = "",
  connectedOnly = false,
  externalAddOpen,
  onExternalAddOpenChange,
  externalOpenApiOpen,
  onExternalOpenApiOpenChange,
  externalEditingServerId,
  onExternalEditingServerConsumed,
  onConnectorPublished,
  onServersChange,
}: RemoteMcpSectionProps) {
  const toast = useToast();
  const [confirm, confirmEl] = useConfirm();

  const [localServers, setLocalServers] = useState<RemoteMcpServerView[]>(
    () => controlledServers ?? [],
  );
  const servers = controlledServers ?? localServers;
  const serversRef = useRef(servers);
  serversRef.current = servers;

  const [loaded, setLoaded] = useState(() => controlledServers !== undefined);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [probingId, setProbingId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<RemoteMcpServerView | null>(null);
  const [selectedPreset, setSelectedPreset] = useState<RemoteMcpPreset | null>(null);
  const [presetCategory, setPresetCategory] = useState<RemoteMcpPresetCategory | "all">("all");
  const [openApiOpen, setOpenApiOpen] = useState(false);

  const onServersChangeRef = useRef(onServersChange);
  onServersChangeRef.current = onServersChange;

  const applyServers = useCallback((next: RemoteMcpServerView[]) => {
    setLocalServers(next);
    onServersChangeRef.current?.(next);
  }, []);

  const loadServers = useCallback(async () => {
    setLoadError(null);
    try {
      const res = await remoteMcpApi.listServers(auth);
      const next = Array.isArray(res?.servers) ? res.servers : [];
      setLocalServers(next);
      setLoaded(true);
      onServersChangeRef.current?.(next);
    } catch (e) {
      // Preserve previously known servers on transient error instead of wiping parent store state.
      setLoadError(errText(e, "自定义插件列表加载失败，请重试"));
      setLoaded(true);
    }
  }, [auth]);

  useEffect(() => {
    void loadServers();
  }, [loadServers]);

  const handledEditIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!externalEditingServerId) {
      handledEditIdRef.current = null;
      return;
    }
    if (handledEditIdRef.current === externalEditingServerId) return;
    const target = servers.find((s) => s.id === externalEditingServerId);
    if (!target) return;
    handledEditIdRef.current = externalEditingServerId;
    setEditing(target);
    setSelectedPreset(null);
    setModalOpen(true);
    onExternalEditingServerConsumed?.();
  }, [externalEditingServerId, servers, onExternalEditingServerConsumed]);

  useEffect(() => {
    if (externalAddOpen) {
      setEditing(null);
      setSelectedPreset(null);
      setModalOpen(true);
    }
  }, [externalAddOpen]);

  useEffect(() => {
    if (externalOpenApiOpen) {
      setOpenApiOpen(true);
    }
  }, [externalOpenApiOpen]);

  const closeMcpModal = () => {
    setModalOpen(false);
    setEditing(null);
    setSelectedPreset(null);
    onExternalAddOpenChange?.(false);
  };

  const closeOpenApiModal = () => {
    setOpenApiOpen(false);
    onExternalOpenApiOpenChange?.(false);
  };

  const handleToggleEnabled = async (srv: RemoteMcpServerView, nextEnabled: boolean) => {
    if (togglingId === srv.id) return;
    setTogglingId(srv.id);
    applyServers(
      serversRef.current.map((item) =>
        item.id === srv.id ? { ...item, enabled: nextEnabled } : item,
      ),
    );
    try {
      const res = await remoteMcpApi.updateServer(auth, srv.id, { enabled: nextEnabled });
      applyServers(
        serversRef.current.map((item) => (item.id === srv.id ? res.server : item)),
      );
    } catch (e) {
      applyServers(
        serversRef.current.map((item) =>
          item.id === srv.id ? { ...item, enabled: srv.enabled } : item,
        ),
      );
      toast(errText(e, "更新插件状态失败"), "error");
    } finally {
      setTogglingId(null);
    }
  };

  const handleProbe = async (srv: RemoteMcpServerView) => {
    if (probingId === srv.id) return;
    setProbingId(srv.id);
    try {
      const res = await remoteMcpApi.probeServer(auth, srv.id);
      applyServers(
        serversRef.current.map((item) => (item.id === srv.id ? res.server : item)),
      );
      toast(`「${srv.name}」连接正常，发现 ${res.probe.tools.length} 个工具`, "success");
    } catch (e) {
      toast(errText(e, `重测「${srv.name}」失败`), "error");
      await loadServers();
    } finally {
      setProbingId(null);
    }
  };

  const handleDelete = async (srv: RemoteMcpServerView) => {
    const choice = await confirm({
      title: `删除自定义插件「${srv.name}」？`,
      body: "删除后将立即清除服务端加密凭据与工具缓存，无法撤销。",
      confirmText: "删除",
      danger: true,
    });
    if (!choice) return;
    try {
      await remoteMcpApi.deleteServer(auth, srv.id);
      applyServers(serversRef.current.filter((item) => item.id !== srv.id));
      toast(`已删除「${srv.name}」`, "success");
    } catch (e) {
      toast(errText(e, "删除自定义插件失败"), "error");
    }
  };

  const needle = searchNeedle.trim().toLowerCase();
  const visibleServers = servers.filter((srv) => {
    if (connectedOnly && !srv.enabled) return false;
    if (!needle) return true;
    return `${srv.name} ${srv.slug} ${srv.url} ${srv.tools.map((t) => t.name).join(" ")}`
      .toLowerCase()
      .includes(needle);
  });

  const visiblePresets = useMemo(() => {
    return REMOTE_MCP_PRESETS.filter((preset) => {
      if (needle) {
        return matchesRemoteMcpPresetSearch(preset, needle);
      }
      if (presetCategory !== "all" && preset.category !== presetCategory) {
        return false;
      }
      return true;
    });
  }, [needle, presetCategory]);

  return (
    <section
      data-testid="remote-mcp-section"
      aria-label="自定义插件（MCP）"
      className="rounded-2xl border border-border bg-surface p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Server size={16} className="shrink-0 text-accent" aria-hidden="true" />
            <h3 className="text-section font-semibold text-fg">
              自定义插件（MCP）
            </h3>
            {servers.length > 0 && (
              <Badge tone="neutral" size="sm">
                {servers.length}
              </Badge>
            )}
          </div>
          <p className="mt-0.5 text-meta text-muted">
            直连任意 Streamable HTTP / SSE 远程 MCP 服务，自动发现工具；凭据仅留服务端加密托管。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            data-testid="open-openapi-import-btn"
            onClick={() => setOpenApiOpen(true)}
          >
            <FileCode2 size={14} aria-hidden="true" />
            <span>导入 OpenAPI</span>
          </Button>
          <Button
            variant="primary"
            size="sm"
            data-testid="add-remote-mcp-btn"
            onClick={() => {
              setEditing(null);
              setSelectedPreset(null);
              setModalOpen(true);
            }}
          >
            <Plus size={14} aria-hidden="true" />
            <span>添加 MCP 服务</span>
          </Button>
        </div>
      </div>

      {loadError && (
        <Alert
          tone="warning"
          density="compact"
          className="mt-3"
          data-testid="remote-mcp-load-error"
          action={
            <Button size="sm" variant="secondary" onClick={() => void loadServers()}>
              重试
            </Button>
          }
        >
          加载失败：{loadError}
        </Alert>
      )}

      {loaded && visibleServers.length > 0 && (
        <ul
          data-testid="remote-mcp-server-list"
          className="mt-3.5 grid grid-cols-1 gap-3 md:grid-cols-2"
        >
          {visibleServers.map((srv) => {
            const expanded = expandedId === srv.id;
            const queryParamKeys = srv.queryParamKeys ?? [];
            const hasQueryKey = queryParamKeys.length > 0;
            const maskedUrl = maskSensitiveRemoteMcpUrl(srv.url);
            const showPrimaryAsQueryKey = srv.authType === "none" && hasQueryKey;
            const showAdditionalQueryBadge = srv.authType !== "none" && hasQueryKey;
            return (
              <li
                key={srv.id}
                data-remote-mcp-card={srv.slug}
                className="flex flex-col gap-2.5 rounded-xl border border-border/80 bg-bg/50 p-3.5"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <StatusDot
                        tone={
                          !srv.enabled
                            ? "neutral"
                            : srv.lastProbeError
                              ? "warning"
                              : "success"
                        }
                      />
                      <span className="truncate text-body font-semibold text-fg">
                        {srv.name}
                      </span>
                      <Badge tone="neutral" size="sm">
                        {srv.transport === "sse" ? "SSE" : "Streamable HTTP"}
                      </Badge>
                      <Badge
                        tone={srv.hasCredentials || hasQueryKey ? "accent" : "neutral"}
                        size="sm"
                      >
                        {(srv.hasCredentials || hasQueryKey) && (
                          <KeyRound size={11} aria-hidden="true" />
                        )}
                        <span>
                          {showPrimaryAsQueryKey ? "Query Key" : AUTH_BADGE_LABEL[srv.authType]}
                        </span>
                      </Badge>
                      {showAdditionalQueryBadge && (
                        <Badge tone="accent" size="sm">
                          <KeyRound size={11} aria-hidden="true" />
                          <span>Query Key</span>
                        </Badge>
                      )}
                    </div>
                    <div className="mt-1 truncate font-mono text-caption text-muted">
                      {maskedUrl}
                    </div>
                  </div>
                  <Switch
                    checked={srv.enabled}
                    disabled={togglingId === srv.id}
                    aria-label={`启用或停用「${srv.name}」`}
                    onCheckedChange={(checked) => void handleToggleEnabled(srv, checked)}
                  />
                </div>

                {srv.lastProbeError && (
                  <Alert tone="warning" density="compact">
                    最近探测异常：{srv.lastProbeError}
                  </Alert>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                  <button
                    type="button"
                    onClick={() => setExpandedId(expanded ? null : srv.id)}
                    className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-caption font-medium text-muted transition-colors hover:bg-hover hover:text-fg"
                  >
                    <Wrench size={12} aria-hidden="true" />
                    <span>已发现 {srv.toolCount} 个工具</span>
                    {srv.tools.length > 0 &&
                      (expanded ? (
                        <ChevronUp size={12} aria-hidden="true" />
                      ) : (
                        <ChevronDown size={12} aria-hidden="true" />
                      ))}
                  </button>

                  <div className="flex items-center gap-1">
                    <Button
                      variant="ghost"
                      size="sm"
                      loading={probingId === srv.id}
                      onClick={() => void handleProbe(srv)}
                    >
                      <RefreshCw size={13} aria-hidden="true" />
                      <span>重测</span>
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`编辑「${srv.name}」`}
                      onClick={() => {
                        setEditing(srv);
                        setSelectedPreset(null);
                        setModalOpen(true);
                      }}
                    >
                      <Pencil size={13} aria-hidden="true" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`删除「${srv.name}」`}
                      onClick={() => void handleDelete(srv)}
                    >
                      <Trash2 size={13} aria-hidden="true" />
                    </Button>
                  </div>
                </div>

                {expanded && srv.tools.length > 0 && (
                  <ul className="max-h-40 space-y-1 overflow-y-auto border-t border-border/60 pt-2">
                    {srv.tools.map((tool) => (
                      <li key={tool.name} className="rounded-md bg-hover/50 px-2 py-1 text-caption">
                        <span className="font-mono font-semibold text-fg">{tool.name}</span>
                        {tool.description && (
                          <span className="ml-1.5 text-muted">{tool.description}</span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {loaded && servers.length === 0 && !needle && !loadError && (
        <div className="mt-3 rounded-xl border border-dashed border-border/80 px-3.5 py-3 text-meta text-muted">
          {connectedOnly
            ? "尚未接入自定义插件（MCP）。可切换到全部插件查看国内快捷模板，或点击右上角「+ 添加 MCP 服务」/「导入 OpenAPI」。"
            : "尚未添加自定义插件（MCP）。可直接从下方国内快捷模板一键接入，或点击右上角「+ 添加 MCP 服务」自定义挂载 /「导入 OpenAPI」生成插件配置。"}
        </div>
      )}

      {!connectedOnly && (
        <div
          data-testid="remote-mcp-presets"
          className="mt-4 border-t border-border/70 pt-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h4 className="text-body font-semibold text-fg">国内生态 MCP 快捷模板</h4>
              <p className="text-caption text-muted">
                精选阿里云百炼、魔搭广场与国内官方远程 MCP，点选自动预填端点与鉴权指引
              </p>
            </div>
            {!needle && (
              <div
                role="group"
                aria-label="MCP 快捷模板分类"
                className="flex flex-wrap items-center gap-1.5"
              >
                <Chip
                  size="sm"
                  selected={presetCategory === "all"}
                  onClick={() => setPresetCategory("all")}
                >
                  全部
                </Chip>
                {REMOTE_MCP_PRESET_CATEGORIES.map((cat) => (
                  <Chip
                    key={cat.id}
                    size="sm"
                    selected={presetCategory === cat.id}
                    onClick={() => setPresetCategory(cat.id)}
                  >
                    {cat.label}
                  </Chip>
                ))}
              </div>
            )}
          </div>

          {visiblePresets.length === 0 ? (
            <div className="mt-3 rounded-xl border border-dashed border-border/80 px-3.5 py-3 text-caption text-muted">
              未找到匹配的国内 MCP 快捷模板。
            </div>
          ) : (
            <ul className="mt-3 grid grid-cols-1 gap-2.5 md:grid-cols-2 lg:grid-cols-3">
              {visiblePresets.map((preset) => {
                const matched = findMatchingServerForPreset(preset, servers);
                return (
                  <li
                    key={preset.slug}
                    data-remote-mcp-preset={preset.slug}
                    className="flex flex-col justify-between gap-2.5 rounded-xl border border-border/80 bg-bg/50 p-3 transition-colors hover:border-border"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="shrink-0 rounded-md border border-border/70 bg-surface px-1.5 py-0.5 text-caption font-medium text-muted">
                          {preset.vendorBadge}
                        </span>
                        <span
                          title={preset.name}
                          className="truncate text-body font-medium text-fg"
                        >
                          {preset.name}
                        </span>
                      </div>
                      <p
                        title={preset.summary}
                        className="mt-1 line-clamp-1 text-caption text-muted"
                      >
                        {preset.summary}
                      </p>
                    </div>

                    <div className="flex items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1">
                        <Badge tone="neutral" size="sm">
                          {preset.transport === "sse" ? "SSE" : "HTTP"}
                        </Badge>
                        <Badge tone="neutral" size="sm">
                          {PRESET_AUTH_LABEL[preset.authMode]}
                        </Badge>
                      </div>
                      {matched ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label={`已接入 ${preset.name}`}
                          onClick={() => {
                            setEditing(matched);
                            setSelectedPreset(null);
                            setModalOpen(true);
                          }}
                        >
                          <Check size={13} className="text-success" aria-hidden="true" />
                          <span>已接入</span>
                        </Button>
                      ) : (
                        <Button
                          variant="secondary"
                          size="sm"
                          aria-label={`接入 ${preset.name}`}
                          onClick={() => {
                            setEditing(null);
                            setSelectedPreset(preset);
                            setModalOpen(true);
                          }}
                        >
                          <span>接入</span>
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      <RemoteMcpModal
        auth={auth}
        open={modalOpen}
        editing={editing}
        preset={selectedPreset}
        onClose={closeMcpModal}
        onSaved={(saved) => {
          const current = serversRef.current;
          const exists = current.some((s) => s.id === saved.id);
          applyServers(
            exists ? current.map((s) => (s.id === saved.id ? saved : s)) : [saved, ...current],
          );
          toast(editing ? `已更新「${saved.name}」` : `已添加自定义插件「${saved.name}」`, "success");
        }}
      />

      <OpenApiImportModal
        auth={auth}
        open={openApiOpen}
        onClose={closeOpenApiModal}
        onPublished={onConnectorPublished}
      />

      {confirmEl}
    </section>
  );
}
