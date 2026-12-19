import { useCallback, useEffect, useMemo, useState, type RefObject } from "react";
import { Smartphone } from "lucide-react";
import { COMPOSER_TRAY_PRIORITY, type ComposerTrayItem } from "../chat/composerTray";
import { SolarIcon } from "../ui/SolarIcons";

type BuildMode = "app" | "website";
type Selection = { owner: string; mode: BuildMode };

export function useComposerBuildMode(
  owner: string,
  assistantMode: boolean,
  input: RefObject<HTMLTextAreaElement | null>,
  websiteMode?: boolean,
  onToggleWebsiteMode?: () => void,
) {
  // Scope by the actual pending session id, not the shared "new" draft bucket.
  // First send keeps it; opening a different chat must never inherit it.
  const [selection, setSelection] = useState<Selection | null>(null);
  const active = !assistantMode && selection?.owner === owner ? selection.mode : null;
  const app = active === "app";
  const website = !assistantMode && !app && (websiteMode ?? active === "website");
  useEffect(() => {
    setSelection((prev) => !assistantMode && prev?.owner === owner ? prev : null);
  }, [owner, assistantMode]);

  const toggleWebsite = useCallback(() => {
    if (onToggleWebsiteMode) {
      setSelection(null);
      onToggleWebsiteMode();
    } else {
      setSelection(website ? null : { owner, mode: "website" });
    }
  }, [onToggleWebsiteMode, owner, website]);
  const restoreApp = useCallback(() => {
    if (assistantMode || app) return;
    if (websiteMode) onToggleWebsiteMode?.();
    setSelection({ owner, mode: "app" });
  }, [app, assistantMode, onToggleWebsiteMode, owner, websiteMode]);
  const toggleApp = useCallback(() => {
    if (app) setSelection(null);
    else restoreApp();
    // Stay in the initiating gesture for mobile keyboard activation.
    input.current?.focus({ preventScroll: true });
  }, [app, input, restoreApp]);

  const tray = useMemo<ComposerTrayItem | null>(() => !app && !website ? null : {
    id: app ? "app-mode" : "website-mode",
    priority: COMPOSER_TRAY_PRIORITY.ACTIVE_MODE - 5,
    tone: "info",
    icon: app ? <Smartphone size={14} aria-hidden /> : <SolarIcon name="sites" size={14} />,
    label: app ? "应用开发" : "网站构建模式",
    detail: app ? "说说需求，或发一张参考图" : "按站点工程规范构建与预览",
    onDismiss: app ? toggleApp : toggleWebsite,
    dismissLabel: app ? "关闭应用开发模式" : "关闭网站构建模式",
    testId: app ? "composer-app-mode-tray" : "composer-website-mode-tray",
  }, [app, website, toggleApp, toggleWebsite]);
  return { app, website, toggleApp, toggleWebsite, restoreApp, tray };
}
