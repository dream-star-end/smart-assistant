// OCV5-593 media studio — full-page surface at /studio (lazy chunk). Visible only when
// GET /api/studio/providers answers 200 for this account; anything else shows a quiet
// "not open" page with a way back to chat.

import { Clapperboard, MessageSquare, Moon, Sun } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { useStudioAvailability } from "../../hooks/useStudioProviders";
import type { Theme } from "../../hooks/useTheme";
import { type StudioRoute, parseStudioPath, studioHref } from "../../lib/studio/path";
import type { AuthSession } from "../../lib/types";
import { useToast } from "../ui";
import "./studio.css";
import { ProjectShell } from "./ProjectShell";
import { StateView } from "./StateViews";
import { StudioHome } from "./StudioHome";

export interface StudioAppProps {
  auth: AuthSession;
  theme: string;
  onCycleTheme: () => void;
  onSetTheme?: (theme: Theme) => void;
  userCredits?: string | null;
}

function resolveDark(theme: string): boolean {
  if (theme === "dark") return true;
  if (theme === "light") return false;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  }
  return typeof document !== "undefined" && document.documentElement.classList.contains("dark");
}

export function StudioApp({
  auth,
  theme,
  onCycleTheme,
  onSetTheme,
  userCredits,
}: StudioAppProps) {
  const availability = useStudioAvailability(auth);
  const toast = useToast();
  const [route, setRoute] = useState<StudioRoute | null>(() =>
    parseStudioPath(location.pathname, location.search),
  );
  const [localDark, setLocalDark] = useState<boolean>(() => resolveDark(theme));

  useEffect(() => {
    setLocalDark(resolveDark(theme));
  }, [theme]);

  useEffect(() => {
    const onPop = () => setRoute(parseStudioPath(location.pathname, location.search));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const navigate = useCallback((next: StudioRoute, replace = false) => {
    const href = studioHref(next);
    if (href !== location.pathname + location.search) {
      if (replace) history.replaceState(null, "", href);
      else history.pushState(null, "", href);
    }
    setRoute(next);
  }, []);

  const dark = localDark;

  const handleToggleTheme = useCallback(() => {
    const nextDark = !dark;
    const nextTheme: Theme = nextDark ? "dark" : "light";
    setLocalDark(nextDark);
    document.documentElement.classList.toggle("dark", nextDark);
    if (onSetTheme) {
      onSetTheme(nextTheme);
    } else {
      try {
        localStorage.setItem("oc_theme", nextTheme);
      } catch {
        /* ignore */
      }
      onCycleTheme();
    }
    toast(nextDark ? "已切换至深色主题" : "已切换至浅色主题", "info");
  }, [dark, onSetTheme, onCycleTheme, toast]);

  return (
    <div className="studio-root" data-testid="studio-root">
      {route?.kind !== "project" || availability.state !== "available" ? (
        <nav className="st-rail" aria-label="工作台导航">
          <div className="st-brand" aria-hidden="true">
            从
          </div>
          <a className="st-ri" href="/" title="对话" aria-label="对话">
            <MessageSquare />
          </a>
          <a
            className="st-ri"
            href="/studio"
            title="媒体工作台"
            aria-label="媒体工作台"
            aria-current="page"
            onClick={(e) => {
              e.preventDefault();
              navigate({ kind: "home" });
            }}
          >
            <Clapperboard />
          </a>
          <div style={{ flex: 1 }} />
          <button
            type="button"
            className="st-ri"
            onClick={handleToggleTheme}
            title={dark ? "切换至浅色主题" : "切换至深色主题"}
            aria-label="切换主题"
            aria-pressed={dark}
          >
            {dark ? <Sun /> : <Moon />}
          </button>
        </nav>
      ) : null}
      <div className="st-main">
        {availability.state === "checking" ? (
          <StateView kind="loading" />
        ) : availability.state === "unavailable" ? (
          <StateView
            kind="closed"
            title="媒体工作台暂未开放"
            body="目前只对部分账号开放。开放后，这里会出现你的影片项目。"
            action={{ label: "回到对话", href: "/" }}
          />
        ) : !route ? (
          <StateView
            kind="closed"
            title="页面不存在"
            body="链接可能已失效。"
            action={{ label: "回到工作台", onClick: () => navigate({ kind: "home" }, true) }}
          />
        ) : route.kind === "home" ? (
          <StudioHome
            auth={auth}
            providers={availability.providers}
            navigate={navigate}
            userCredits={userCredits}
          />
        ) : (
          <ProjectShell
            key={`${auth.snapshot().epoch}:${route.id}`}
            dark={dark}
            onCycleTheme={handleToggleTheme}
            shot={route.shot}
            auth={auth}
            projectId={route.id}
            page={route.page}
            providers={availability.providers}
            navigate={navigate}
          />
        )}
      </div>
    </div>
  );
}

export default StudioApp;
