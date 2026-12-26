import type { BuildMode } from "@openclaude/protocol/browser";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type RefObject } from "react";
import { Smartphone } from "lucide-react";
import { domainViews, domainViewsRegistered } from "../../hooks/domainViews";
import {
  inferBuildModeFromMessages,
  readSessionBuildMode,
  subscribeSessionBuildMode,
  writeSessionBuildMode,
  type BuildModeMessageLike,
  type PersistedBuildMode,
} from "../../lib/sessionBuildMode";
import { COMPOSER_TRAY_PRIORITY, type ComposerTrayItem } from "../chat/composerTray";
import { SolarIcon } from "../ui/SolarIcons";

type Selection = { owner: string; mode: PersistedBuildMode };

export function useComposerBuildMode(
  owner: string,
  assistantMode: boolean,
  input: RefObject<HTMLTextAreaElement | null>,
  websiteMode?: boolean,
  onToggleWebsiteMode?: () => void,
  messages?: readonly BuildModeMessageLike[] | null,
) {
  // Scope by the actual pending session id, persisted in localStorage with explicit "off"
  // so reopening an app-mode chat restores the mode unless the user explicitly dismissed it.
  const [selection, setSelection] = useState<Selection | null>(null);
  const stored = useSyncExternalStore(
    subscribeSessionBuildMode,
    () => (owner ? readSessionBuildMode(owner) : undefined),
    () => undefined,
  );
  const explicit = stored ?? (selection?.owner === owner ? selection.mode : undefined);
  const inferred = useMemo(
    () => (assistantMode || explicit !== undefined ? undefined : inferBuildModeFromMessages(messages)),
    [assistantMode, explicit, messages],
  );
  const active: BuildMode | null = assistantMode
    ? null
    : explicit === "app" || explicit === "website"
      ? explicit
      : explicit === "off"
        ? null
        : (inferred ?? null);
  const app = active === "app";
  const website = !assistantMode && !app && (websiteMode ?? active === "website");
  useEffect(() => {
    setSelection((prev) => (!assistantMode && prev?.owner === owner ? prev : null));
  }, [owner, assistantMode]);

  useEffect(() => {
    // Fetch only preview code. Mounting opens a session / prompts for device
    // access, so that stays on the existing, explicit preview path.
    if (!app && !website) return;
    const preview = app
      ? import("./HarmonySimulator")
      : domainViewsRegistered() && domainViews().containerPreview?.();
    if (!preview) return;
    void preview.catch(() => { /* A failed warmup must not block typing. */ });
  }, [app, website]);

  const restoreMode = useCallback((next: BuildMode | null) => {
    if (assistantMode) return;
    if (website !== (next === "website")) onToggleWebsiteMode?.();
    const controlled = next === "website" && websiteMode !== undefined;
    const persisted: PersistedBuildMode = next ?? "off";
    if (!controlled) {
      if (owner) writeSessionBuildMode(owner, persisted);
      setSelection({ owner, mode: persisted });
    } else {
      if (owner && readSessionBuildMode(owner) === "app") writeSessionBuildMode(owner, "off");
      setSelection(null);
    }
  }, [assistantMode, onToggleWebsiteMode, owner, website, websiteMode]);

  const toggle = useCallback((next: BuildMode | null) => {
    restoreMode(next);
    // Stay in the initiating gesture for mobile keyboard activation.
    input.current?.focus({ preventScroll: true });
  }, [input, restoreMode]);
  const toggleWebsite = useCallback(() => toggle(website ? null : "website"), [toggle, website]);
  const toggleApp = useCallback(() => toggle(app ? null : "app"), [toggle, app]);

  const tray = useMemo<ComposerTrayItem | null>(() => !app && !website ? null : {
    id: app ? "app-mode" : "website-mode",
    priority: COMPOSER_TRAY_PRIORITY.ACTIVE_MODE - 5,
    tone: "info",
    icon: app ? <Smartphone size={14} aria-hidden /> : <SolarIcon name="sites" size={14} />,
    label: app ? "应用开发" : "网站构建模式",
    detail: "说说需求，或发一张参考图",
    onDismiss: app ? toggleApp : toggleWebsite,
    dismissLabel: app ? "关闭应用开发模式" : "关闭网站构建模式",
    testId: app ? "composer-app-mode-tray" : "composer-website-mode-tray",
  }, [app, website, toggleApp, toggleWebsite]);
  return { app, website, toggleApp, toggleWebsite, restoreMode, tray };
}
