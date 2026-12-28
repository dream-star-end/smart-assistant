import { useCallback, useEffect, useState } from "react";
import { notifyActivePluginsChanged } from "../../../hooks/useActivePluginsList";
import { getPluginStoreMeta } from "../../../lib/pluginStoreCatalog";
import { type RemoteMcpServerView, remoteMcpApi } from "../../../lib/remoteMcpApi";
import type { RemoteMcpPreset } from "../../../lib/remoteMcpPresets";
import type { AuthSession } from "../../../lib/types";
import type { ConfirmChoice } from "../../ui";
import { errText, probeErrorText } from "../plugins/shared";
import { CUSTOM_REMOTE_KEY_PREFIX } from "./types";

type ConfirmFn = (opts: {
  title: string;
  body: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
}) => Promise<ConfirmChoice | boolean>;

type ToastFn = (msg: string, tone?: "info" | "success" | "error") => void;

/** 管理远程 MCP 服务器的拉取、即装即用预设接入、启停、探测与移除操作。 */
export function useRemoteMcpActions({
  auth,
  confirm,
  toast,
  onServerRemoved,
}: {
  auth: AuthSession;
  confirm: ConfirmFn;
  toast: ToastFn;
  onServerRemoved: (removedKey: string) => void;
}) {
  const [remoteMcpServers, setRemoteMcpServers] = useState<RemoteMcpServerView[]>([]);
  const [remoteServersLoaded, setRemoteServersLoaded] = useState(false);
  const [installingPresetSlug, setInstallingPresetSlug] = useState<string | null>(null);
  const [probingRemoteId, setProbingRemoteId] = useState<string | null>(null);
  const [togglingRemoteId, setTogglingRemoteId] = useState<string | null>(null);

  const loadRemoteServers = useCallback(() => {
    let alive = true;
    remoteMcpApi
      .listServers(auth)
      .then((res) => {
        if (alive) setRemoteMcpServers(Array.isArray(res?.servers) ? res.servers : []);
      })
      .catch(() => {
        // Keep previously loaded servers on transient failure so store state is not wiped.
      })
      .finally(() => {
        if (alive) setRemoteServersLoaded(true);
      });
    return () => {
      alive = false;
    };
  }, [auth]);

  useEffect(() => loadRemoteServers(), [loadRemoteServers]);

  const upsertRemoteServer = useCallback((saved: RemoteMcpServerView) => {
    setRemoteMcpServers((prev) => {
      const exists = prev.some((s) => s.id === saved.id);
      return exists ? prev.map((s) => (s.id === saved.id ? saved : s)) : [saved, ...prev];
    });
  }, []);

  const handleInstantInstallPreset = useCallback(
    async (preset: RemoteMcpPreset) => {
      if (installingPresetSlug) return;
      const meta = getPluginStoreMeta(preset.slug, {
        label: preset.shortName,
        description: preset.summary,
        developer: preset.vendor,
      });
      setInstallingPresetSlug(preset.slug);
      try {
        const res = await remoteMcpApi.createServer(auth, {
          name: meta.serviceName ?? meta.displayName,
          slug: preset.slug,
          url: preset.defaultUrl,
          transport: preset.transport,
          authType: "none",
          autoProbe: true,
        });
        const saved = res.server;
        upsertRemoteServer(saved);
        notifyActivePluginsChanged();
        if (saved.lastProbeError) {
          toast(
            `已添加「${meta.displayName}」，但连接检测异常：${probeErrorText(saved.lastProbeError)}（可在详情页重测或移除）`,
            "error",
          );
        } else {
          const countText = saved.toolCount > 0 ? `（就绪 ${saved.toolCount} 项能力）` : "";
          toast(`已启用「${meta.displayName}」${countText}，可直接在对话中使用`, "success");
        }
      } catch (e) {
        toast(errText(e, `启用「${meta.displayName}」失败，请稍后重试`), "error");
      } finally {
        setInstallingPresetSlug(null);
      }
    },
    [auth, installingPresetSlug, toast, upsertRemoteServer],
  );

  const handleToggleRemoteEnabled = useCallback(
    async (srv: RemoteMcpServerView, nextEnabled: boolean) => {
      if (togglingRemoteId === srv.id) return;
      setTogglingRemoteId(srv.id);
      setRemoteMcpServers((prev) =>
        prev.map((item) => (item.id === srv.id ? { ...item, enabled: nextEnabled } : item)),
      );
      try {
        const res = await remoteMcpApi.updateServer(auth, srv.id, { enabled: nextEnabled });
        setRemoteMcpServers((prev) =>
          prev.map((item) => (item.id === srv.id ? res.server : item)),
        );
        toast(
          nextEnabled ? `已启用「${res.server.name}」` : `已停用「${res.server.name}」`,
          "success",
        );
        notifyActivePluginsChanged();
      } catch (e) {
        setRemoteMcpServers((prev) =>
          prev.map((item) => (item.id === srv.id ? { ...item, enabled: srv.enabled } : item)),
        );
        toast(errText(e, "更新插件状态失败，请重试"), "error");
      } finally {
        setTogglingRemoteId(null);
      }
    },
    [auth, toast, togglingRemoteId],
  );

  const handleProbeRemoteServer = useCallback(
    async (srv: RemoteMcpServerView) => {
      if (probingRemoteId === srv.id) return;
      setProbingRemoteId(srv.id);
      try {
        const res = await remoteMcpApi.probeServer(auth, srv.id);
        setRemoteMcpServers((prev) =>
          prev.map((item) => (item.id === srv.id ? res.server : item)),
        );
        toast(`「${res.server.name}」连接正常，可用 ${res.probe.tools.length} 项能力`, "success");
      } catch (e) {
        toast(errText(e, `检测「${srv.name}」连接失败`), "error");
        loadRemoteServers();
      } finally {
        setProbingRemoteId(null);
      }
    },
    [auth, loadRemoteServers, probingRemoteId, toast],
  );

  const handleDeleteRemoteServer = useCallback(
    async (srv: RemoteMcpServerView, displayName: string) => {
      const ok = await confirm({
        title: `移除「${displayName}」?`,
        body: "移除后助手将不再使用该插件，已加密保存的凭据会被同步清理。之后随时可以重新安装。",
        confirmText: "移除",
        danger: true,
      });
      if (!ok) return;
      try {
        await remoteMcpApi.deleteServer(auth, srv.id);
        setRemoteMcpServers((prev) => prev.filter((item) => item.id !== srv.id));
        toast(`已移除「${displayName}」`, "success");
        notifyActivePluginsChanged();
        onServerRemoved(`${CUSTOM_REMOTE_KEY_PREFIX}${srv.id}`);
      } catch (e) {
        toast(errText(e, `移除「${displayName}」失败`), "error");
      }
    },
    [auth, confirm, onServerRemoved, toast],
  );

  return {
    remoteMcpServers,
    setRemoteMcpServers,
    remoteServersLoaded,
    installingPresetSlug,
    probingRemoteId,
    togglingRemoteId,
    upsertRemoteServer,
    handleInstantInstallPreset,
    handleToggleRemoteEnabled,
    handleProbeRemoteServer,
    handleDeleteRemoteServer,
  };
}
