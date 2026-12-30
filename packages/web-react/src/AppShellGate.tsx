import { type ComponentType, useEffect, useMemo, useRef, useState } from "react";
import type { AuthMode } from "./components/AuthGate";
import { BootSplash } from "./components/BootSplash";
import { LazyBoundary } from "./components/ChunkErrorBoundary";
import { createRetryableLazy } from "./components/ui/retryableLazy";
import { useAuth, type UseAuth } from "./hooks/useAuth";
import { useSiteReferralAndSsoAuth } from "./hooks/useSiteReferralAndSsoAuth";
import { useTheme } from "./hooks/useTheme";
import { useVisualViewportVars } from "./hooks/useVisualViewportVars";
import { api } from "./lib/api";
import { hasAuthHint } from "./lib/authHint";
import { readNetworkInformation, shouldPrefetchCenters } from "./lib/prefetchPolicy";
import { createSessionListHandoff, type SessionListHandoff } from "./lib/sessionListHandoff";
import { parseSessionPath } from "./lib/sessionPath";
import { DESKTOP_DRAG_INTENT_EVENT, isRunningInDesktopApp } from "./lib/desktopClientDetect";
import { isStudioPath } from "./lib/studio/path";
import type { PublicConfig } from "./lib/types";
import { workspaceImportSettled } from "./registerSW";

export type WorkspaceAuthLifecycleCallbacks = {
  onClearAuth?: () => void;
  onLogout?: () => void;
  onAccountSwitchPending?: () => void;
  onBootAuthed?: () => void;
  onLoginSuccess?: () => void;
};

export type PendingImageCacheClear = "memory" | "persistent" | null;

export interface AuthenticatedWorkspaceProps {
  authState: UseAuth;
  initialSessionList?: SessionListHandoff;
  themeState: ReturnType<typeof useTheme>;
  view: "home" | "app";
  setView: React.Dispatch<React.SetStateAction<"home" | "app">>;
  authMode: AuthMode;
  setAuthMode: React.Dispatch<React.SetStateAction<AuthMode>>;
  publicCfg: PublicConfig | null;
  setPublicCfg: React.Dispatch<React.SetStateAction<PublicConfig | null>>;
  publicCfgRetryNonce: number;
  setPublicCfgRetryNonce: React.Dispatch<React.SetStateAction<number>>;
  initialOrgOpen: boolean;
  onConsumedInitialOrgOpen: () => void;
  siteAuth: ReturnType<typeof useSiteReferralAndSsoAuth>;
  authCallbacksRef: React.MutableRefObject<WorkspaceAuthLifecycleCallbacks>;
  pendingImageCacheClearRef: React.MutableRefObject<PendingImageCacheClear>;
}

const AccountSwitchNotice = createRetryableLazy(() =>
  import("./components/AccountSwitchNotice").then((m) => ({ default: m.AccountSwitchNotice })),
);
const AuthGate = createRetryableLazy(() =>
  import("./components/AuthGate").then((m) => ({ default: m.AuthGate })),
);
const Landing = createRetryableLazy(() =>
  Promise.all([import("./components/Landing"), import("./appLazyViews")]).then(([m]) => ({
    default: m.Landing,
  })),
);
const StudioApp = createRetryableLazy(() =>
  Promise.all([import("./components/studio/StudioApp"), import("./appLazyViews")]).then(([m]) => ({
    default: m.StudioApp,
  })),
);
const DesktopEnrollPage = createRetryableLazy(() =>
  import("./components/DesktopEnrollPage").then((m) => ({ default: m.DesktopEnrollPage })),
);
const NativeAuthorizePage = createRetryableLazy(() =>
  import("./components/NativeAuthorizePage").then((m) => ({ default: m.NativeAuthorizePage })),
);
const LandingTutorialOverlay = createRetryableLazy(() =>
  import("./components/LandingTutorialOverlay").then((m) => ({ default: m.LandingTutorialOverlay })),
);
const AuthenticatedWorkspace = createRetryableLazy(() =>
  import("./AuthenticatedWorkspace")
    .then((m) => ({ default: m.AuthenticatedWorkspace }))
    .finally(workspaceImportSettled),
);
const SitePayCheckoutPage = createRetryableLazy(() =>
  import("./components/sites/SitePayCheckoutPage").then((m) => ({ default: m.SitePayCheckoutPage })),
);
const SharedSessionPage = createRetryableLazy(() =>
  Promise.all([import("./components/SharedSessionPage"), import("./appLazyViews")]).then(([m]) => ({
    default: m.SharedSessionPage,
  })),
);

const SITE_PAY_CHECKOUT_RE = /^\/sites\/pay\/([A-Za-z0-9._-]{1,64})\/?$/;
const PUBLIC_SHARE_RE = /^\/share\/([A-Za-z0-9_-]{32,128})\/?$/;
export const PUBLIC_CONFIG_RETRY_DELAYS_MS = [1000, 2000, 3000] as const;

function parseSitePayOrderNo(pathname: string): string | null {
  const m = SITE_PAY_CHECKOUT_RE.exec(pathname);
  return m ? m[1]! : null;
}

function parsePublicShareToken(pathname: string): string | null {
  const m = PUBLIC_SHARE_RE.exec(pathname);
  return m ? m[1]! : null;
}

function WorkspaceFallback({ initialList }: { initialList?: SessionListHandoff }) {
  useEffect(() => { initialList?.start(); }, [initialList]);
  return <BootSplash slowHint="正在加载工作区…" />;
}

function SplashFallback() {
  return <BootSplash />;
}

function saveLandingStarterPrompt(prompt: string | undefined) {
  if (!prompt) return;
  try {
    sessionStorage.setItem(
      "oc_v5_pending_case",
      JSON.stringify({ source: "landing", starterPrompt: prompt }),
    );
  } catch (err) {
    void err;
  }
}

/**
 * 首屏轻量文件拖拽守门层：
 * - 将 GlobalFileDropOverlay（含 composerDropBus 与 lucide 图标）移出首屏静态闭包；
 * - 真正挂载前先在 window 上保底拦截 Files 拖拽的浏览器默认跳转（桌面端 drop 不抢占文件夹 will-navigate），
 *   并在首次拖入文件 / 桌面拖拽意图事件 / 进入工作区（warm）时按需加载完整浮层；
 * - 动态 import 失败时重置 pending，下次拖拽可自行恢复，不永久锁死。
 */
function DeferredGlobalFileDropOverlay({ warm }: { warm: boolean }) {
  const [Overlay, setOverlay] = useState<ComponentType | null>(null);

  useEffect(() => {
    if (Overlay) return;
    let active = true;
    let pending = false;
    const load = () => {
      if (pending) return;
      pending = true;
      void import("./components/GlobalFileDropOverlay")
        .then((m) => {
          if (active) setOverlay(() => m.GlobalFileDropOverlay);
        })
        .catch(() => {
          pending = false;
        });
    };
    if (warm) load();
    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
    const onDrag = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      load();
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      if (!isRunningInDesktopApp()) e.preventDefault();
      load();
    };
    window.addEventListener("dragenter", onDrag);
    window.addEventListener("dragover", onDrag);
    window.addEventListener("drop", onDrop);
    window.addEventListener(DESKTOP_DRAG_INTENT_EVENT, load);
    return () => {
      active = false;
      window.removeEventListener("dragenter", onDrag);
      window.removeEventListener("dragover", onDrag);
      window.removeEventListener("drop", onDrop);
      window.removeEventListener(DESKTOP_DRAG_INTENT_EVENT, load);
    };
  }, [Overlay, warm]);

  return Overlay ? <Overlay /> : null;
}

export function AppShellGate() {
  useVisualViewportVars();
  const [warmDropOverlay, setWarmDropOverlay] = useState(false);
  return (
    <>
      <DeferredGlobalFileDropOverlay warm={warmDropOverlay} />
      <AppShellGateInner onWarmDropOverlay={() => setWarmDropOverlay(true)} />
    </>
  );
}

function AppShellGateInner({ onWarmDropOverlay }: { onWarmDropOverlay: () => void }) {
  const desktopApp = isRunningInDesktopApp();
  const [pathname, setPathname] = useState(() => location.pathname);
  useEffect(() => {
    const syncPath = () => setPathname(location.pathname);
    window.addEventListener("popstate", syncPath);
    return () => window.removeEventListener("popstate", syncPath);
  }, []);
  const params = new URLSearchParams(location.search);
  const demo = params.get("demo") === "1";
  const resetToken =
    !demo && pathname === "/reset-password" ? params.get("token") || undefined : undefined;
  const desktopEnroll = !demo && pathname === "/desktop/enroll";
  const nativeAuthorize = !demo && pathname === "/auth/native/authorize";
  const studio = !demo && isStudioPath(pathname);
  const sitePayOrderNo = !demo ? parseSitePayOrderNo(pathname) : null;
  const shareToken = !demo ? parsePublicShareToken(pathname) : null;
  const routingEnabled =
    !demo &&
    !resetToken &&
    !desktopEnroll &&
    !nativeAuthorize &&
    !studio &&
    !sitePayOrderNo &&
    !shareToken;
  const hasSiteInvite = Boolean(params.get("siteInvite")?.trim());

  const hasDelivery = routingEnabled && /^[0-9a-f]{32}$/.test(params.get("delivery") ?? "");
  const [view, setView] = useState<"home" | "app">(
    desktopApp || resetToken || desktopEnroll || nativeAuthorize || hasSiteInvite || hasDelivery ? "app" : "home",
  );
  const [authMode, setAuthMode] = useState<AuthMode>(resetToken ? "reset" : "login");
  const [initialOrgOpen, setInitialOrgOpen] = useState(false);
  const [landingTutorialOpen, setLandingTutorialOpen] = useState(
    () => routingEnabled && params.get("panel") === "help",
  );
  const [publicCfg, setPublicCfg] = useState<PublicConfig | null>(null);
  const [publicCfgError, setPublicCfgError] = useState(false);
  const [publicCfgRetryNonce, setPublicCfgRetryNonce] = useState(0);

  const themeState = useTheme();
  const { theme, cycle } = themeState;
  const siteAuth = useSiteReferralAndSsoAuth({ demo, setAuthMode, setView });

  const authCallbacksRef = useRef<WorkspaceAuthLifecycleCallbacks>({});
  const pendingImageCacheClearRef = useRef<PendingImageCacheClear>(null);

  const authState = useAuth({
    demo,
    resetToken,
    initialUser: demo ? { id: "demo", displayName: "演示用户", roles: ["user"] } : null,
    onClearAuth: () => {
      siteAuth.resetRegistrationFlag();
      if (authCallbacksRef.current.onClearAuth) {
        authCallbacksRef.current.onClearAuth();
      } else {
        pendingImageCacheClearRef.current = "persistent";
      }
      setView(desktopApp || nativeAuthorize || hasDelivery ? "app" : siteAuth.clearAuthDestination());
    },
    onLogout: () => {
      authCallbacksRef.current.onLogout?.();
    },
    onSessionExpired: () => {
      setAuthMode("login");
      setView("app");
    },
    onAccountSwitchPending: () => {
      authCallbacksRef.current.onAccountSwitchPending?.();
    },
    onBootAuthed: () => {
      if (authCallbacksRef.current.onBootAuthed) {
        authCallbacksRef.current.onBootAuthed();
      } else {
        pendingImageCacheClearRef.current = "memory";
      }
      if (!siteAuth.handleBootAuthed()) setView("app");
    },
    onLoginSuccess: () => {
      if (authCallbacksRef.current.onLoginSuccess) {
        authCallbacksRef.current.onLoginSuccess();
      } else {
        pendingImageCacheClearRef.current = "persistent";
      }
      siteAuth.handleLoginSuccess(authState.authRef);
    },
  });

  const {
    auth,
    pendingAccount,
    accountSwitchReady,
    acceptAccountSwitch,
    authed,
    user,
    authLoading,
    authError,
    authRecoveryAvailable,
    retryBoot,
    dismissAuthRecovery,
    booting,
    laneReady,
    login,
    register,
    verifyEmail,
    resendVerification,
    requestReset,
    confirmReset,
    refreshMe,
  } = authState;

  // Only a committed workspace fallback can start the request. The static
  // preload during boot, public routes and pending switches cannot access it.
  const identity = authState.resolvedIdentity;
  const initialList = useMemo(
    () => auth && identity && !demo ? createSessionListHandoff(auth, identity) : undefined,
    [auth, identity, demo],
  );

  // 进入已登录工作区 / Studio / Demo 时并行预热全局拖拽浮层，确保用户第一次拖拽零延迟。
  useEffect(() => {
    if (demo || (auth && user)) {
      onWarmDropOverlay();
    }
  }, [auth, demo, onWarmDropOverlay, user]);

  // A returning session deep link needs the workspace after refresh + /me.
  // Overlap static code loading only: the boot/account gates still own the mount.
  useEffect(() => {
    if (!booting || !routingEnabled || !parseSessionPath(pathname)) return;
    if (!hasAuthHint({ failOpen: false }) || !shouldPrefetchCenters(readNetworkInformation())) return;
    // Do not compete with /refresh on a first, uncontrolled navigation. A
    // service worker may claim the page *after* navigation, so controller
    // alone is not evidence that it handled this particular document.
    const nav = performance.getEntriesByType?.("navigation")[0] as PerformanceNavigationTiming | undefined;
    if (!nav?.workerStart) return;
    // Let the initial refresh take its turn first. A rejected load is
    // cleared by createRetryableLazy and can be retried on real render.
    const timer = window.setTimeout(() => void AuthenticatedWorkspace.preload().catch(() => {}), 0);
    return () => window.clearTimeout(timer);
  }, [booting, pathname, routingEnabled]);

  // 进入登录页（view=app 且未认证）时拉公开配置：决定 AuthGate 是否渲染真 Turnstile
  // widget。失败采用 1s -> 2s -> 3s 退避重试最多 3 次，超限后外显 publicCfgError；停在首页（home）/demo/已登录均不拉。
  useEffect(() => {
    if (demo || authed || view !== "app") return;
    void publicCfgRetryNonce;
    let cancelled = false;
    let retryTimer: number | undefined;
    let attempt = 0;
    setPublicCfgError(false);

    const load = () => {
      api
        .getPublicConfig()
        .then((c) => {
          if (!cancelled) {
            setPublicCfg(c);
            setPublicCfgError(false);
          }
        })
        .catch(() => {
          if (cancelled) return;
          if (attempt < PUBLIC_CONFIG_RETRY_DELAYS_MS.length) {
            const delay = PUBLIC_CONFIG_RETRY_DELAYS_MS[attempt++]!;
            retryTimer = window.setTimeout(load, delay);
          } else {
            setPublicCfgError(true);
          }
        });
    };
    load();

    return () => {
      cancelled = true;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
    };
  }, [demo, authed, view, publicCfgRetryNonce]);

  if (shareToken) {
    return (
      <LazyBoundary fallback={<SplashFallback />}>
        <SharedSessionPage token={shareToken} />
      </LazyBoundary>
    );
  }

  if (sitePayOrderNo) {
    return (
      <LazyBoundary fallback={<SplashFallback />}>
        <SitePayCheckoutPage orderNo={sitePayOrderNo} />
      </LazyBoundary>
    );
  }

  if (!demo && booting) {
    return <BootSplash slowHint="正在恢复登录…" />;
  }

  if (!demo && pendingAccount) {
    return (
      <LazyBoundary fallback={<SplashFallback />}>
        <AccountSwitchNotice
          name={pendingAccount.displayName}
          ready={accountSwitchReady}
          onAccept={acceptAccountSwitch}
          onRetry={retryBoot}
        />
      </LazyBoundary>
    );
  }

  if (nativeAuthorize) {
    return (
      <LazyBoundary fallback={<SplashFallback />}>
        <NativeAuthorizePage
          authState={authState}
          themeState={themeState}
          publicCfg={publicCfg}
          publicCfgError={publicCfgError}
          onRetryPublicConfig={() => {
            setPublicCfgError(false);
            setPublicCfgRetryNonce((n) => n + 1);
          }}
          onRegistered={() => siteAuth.markRegistered()}
        />
      </LazyBoundary>
    );
  }

  if (!demo && !desktopApp && view === "home" && !authRecoveryAvailable && !desktopEnroll) {
    return (
      <>
        <LazyBoundary fallback={<SplashFallback />}>
          <Landing
            onStart={(prompt) => {
              saveLandingStarterPrompt(prompt);
              setAuthMode("register");
              setView("app");
            }}
            onLogin={() => {
              setAuthMode("login");
              setView("app");
            }}
            onCreateOrg={() => {
              setAuthMode("login");
              setInitialOrgOpen(true);
              setView("app");
            }}
            theme={theme}
            onCycleTheme={cycle}
          />
        </LazyBoundary>
        {landingTutorialOpen && (
          <LazyBoundary fallback={null}>
            <LandingTutorialOverlay
              onClose={() => setLandingTutorialOpen(false)}
              setAuthMode={setAuthMode}
              setView={setView}
            />
          </LazyBoundary>
        )}
      </>
    );
  }

  if (!demo && (!auth || !user)) {
    return (
      <div className="h-full animate-in">
        <LazyBoundary fallback={<SplashFallback />}>
          <AuthGate
            onLogin={login}
            onRegister={async (input) => {
              const res = await register(input);
              siteAuth.markRegistered();
              return res;
            }}
            onVerifyEmail={async (email, code) => {
              siteAuth.markRegistered();
              await verifyEmail(email, code);
            }}
            onResendVerification={resendVerification}
            onRequestReset={requestReset}
            onConfirmReset={confirmReset}
            loading={authLoading}
            error={authError}
            onRetrySession={authRecoveryAvailable ? retryBoot : undefined}
            onBack={
              desktopApp
                ? undefined
                : () => {
                    if (desktopEnroll) {
                      window.location.assign("/");
                      return;
                    }
                    if (authRecoveryAvailable) dismissAuthRecovery();
                    setAuthMode("login");
                    setView("home");
                  }
            }
            theme={theme}
            onCycleTheme={cycle}
            turnstileBypass={publicCfg?.turnstileBypass}
            turnstileSiteKey={publicCfg?.turnstileSiteKey}
            publicCfgError={publicCfgError}
            onRetryPublicConfig={() => {
              setPublicCfgError(false);
              setPublicCfgRetryNonce((n) => n + 1);
            }}
            allowRegistration={publicCfg?.allowRegistration ?? true}
            requireEmailVerified={publicCfg?.requireEmailVerified ?? false}
            initialMode={authMode}
            resetToken={resetToken}
          />
        </LazyBoundary>
      </div>
    );
  }

  if (desktopEnroll && auth) {
    return (
      <LazyBoundary fallback={<SplashFallback />}>
        <DesktopEnrollPage auth={auth} />
      </LazyBoundary>
    );
  }

  if (studio && auth) {
    return (
      <LazyBoundary fallback={<SplashFallback />}>
        <StudioApp
          auth={auth}
          user={user}
          laneReady={laneReady}
          onRefreshBalance={refreshMe}
          theme={theme}
          onCycleTheme={cycle}
          onSetTheme={themeState.setTheme}
          userCredits={user?.credits ?? null}
          onBackToChat={() => {
            try {
              window.history.pushState(null, "", "/");
            } catch {
              // fallback handled by pathname state
            }
            setPathname("/");
          }}
          onOpenChatSession={(sid) => {
            const next = `/s/${encodeURIComponent(sid)}`;
            try {
              window.history.pushState(null, "", next);
            } catch {
              // fallback handled by pathname state
            }
            setPathname(next);
          }}
        />
      </LazyBoundary>
    );
  }

  return (
    <LazyBoundary fallback={<WorkspaceFallback initialList={initialList} />}>
      <AuthenticatedWorkspace
        initialSessionList={initialList}
        authState={authState}
        themeState={themeState}
        view={view}
        setView={setView}
        authMode={authMode}
        setAuthMode={setAuthMode}
        publicCfg={publicCfg}
        setPublicCfg={setPublicCfg}
        publicCfgRetryNonce={publicCfgRetryNonce}
        setPublicCfgRetryNonce={setPublicCfgRetryNonce}
        initialOrgOpen={initialOrgOpen}
        onConsumedInitialOrgOpen={() => setInitialOrgOpen(false)}
        siteAuth={siteAuth}
        authCallbacksRef={authCallbacksRef}
        pendingImageCacheClearRef={pendingImageCacheClearRef}
      />
    </LazyBoundary>
  );
}
