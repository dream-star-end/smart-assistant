import { useMemo } from "react";
import { useAuthAccessGeneration } from "../../hooks/useAuthAccessGeneration";
import { useNativeRead } from "../../hooks/useCodexNative";
import { studioPluginLabels } from "../../lib/studioPluginLabels";
import type { AuthSession } from "../../lib/types";
import type { ComposerAuthInput } from "../ComposerPlusMenu";
import type { ComposerActivePluginSummary } from "./pluginLabel";

function isSession(auth: ComposerAuthInput): auth is AuthSession {
  return typeof auth?.snapshot === "function";
}

export function studioLabel(id: string) {
  return id.startsWith("native:") ? studioPluginLabels.get(id.slice(7)) : undefined;
}

/** Off until the plugin submenu opens. Never use the existence of a title as proof of access. */
export function useComposerStudioPlugins(auth: ComposerAuthInput, open: boolean) {
  const session = open && isSession(auth) ? auth : null;
  useAuthAccessGeneration(session);
  const access = useNativeRead(session, "availability", 0, !!session?.snapshot().token);
  const catalog = useNativeRead(session, "catalog", 0, access.data?.enabled === true);
  const plugins = useMemo(() => {
    const result: ComposerActivePluginSummary[] = [];
    const list = catalog.data?.plugins;
    if (!Array.isArray(list)) return result;
    for (const [name, { title }] of studioPluginLabels) {
      const p = list.find((entry) => entry?.name === name && entry.source === "clarvy-studio");
      if (p?.studioReady === true && p.installed === true && p.enabled === true && p.blocked === null) {
        result.push({ id: `native:${name}`, name: title, kind: "plugin", status: "active" });
      }
    }
    return result;
  }, [catalog.data]);
  return { plugins, loading: access.loading || catalog.loading };
}
