import { useEffect, useState } from "react";
import type { ToastFn } from "../components/ui/Toast";
import { api, getCachedUserStudioAvailable } from "../lib/api";
import { containerPreviewHrefFromTarget } from "../lib/containerPreview";
import { incidentStore } from "../lib/incidentStore";
import { setTimelineLifecycleServerShadow } from "../lib/timeline/shadowLifecycle";
import type { AuthSession, PublicConfig } from "../lib/types";
import { useServerFeatures } from "./useServerFeatures";

export function usePublicConfigFlags(input: {
  demo: boolean;
  authed: boolean;
  tutorialOpen: boolean;
}) {
  const { demo, authed, tutorialOpen } = input;
  const [publicCfg, setPublicCfg] = useState<PublicConfig | null>(null);
  const [signedInCommunityBlog, setSignedInCommunityBlog] = useState<boolean | null>(null);
  const [delegateInflightSurface, setDelegateInflightSurface] = useState<boolean | null>(null);
  const [publicCfgRetryNonce, setPublicCfgRetryNonce] = useState(0);

  const needCommunityBlogFlag = !demo && (authed || tutorialOpen);
  useEffect(() => {
    if (
      !needCommunityBlogFlag ||
      (signedInCommunityBlog !== null && delegateInflightSurface !== null)
    ) {
      return;
    }
    let cancelled = false;
    api
      .getPublicConfig()
      .then((cfg) => {
        if (cancelled) return;
        setSignedInCommunityBlog(cfg.featureCommunityBlog === true);
        setDelegateInflightSurface(cfg.featureDelegateInflight === true);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [needCommunityBlogFlag, signedInCommunityBlog, delegateInflightSurface]);

  const communityBlogEnabled =
    !demo && (signedInCommunityBlog ?? publicCfg?.featureCommunityBlog === true);

  return {
    publicCfg,
    setPublicCfg,
    publicCfgRetryNonce,
    setPublicCfgRetryNonce,
    delegateInflightSurface,
    communityBlogEnabled,
  };
}

function useAppEnvironmentEffects(input: {
  demo: boolean;
  authed: boolean;
  toast: ToastFn;
  onOpenContainerPreview: (url: string) => void;
}) {
  const { demo, authed, toast, onOpenContainerPreview } = input;

  useEffect(
    () =>
      incidentStore.onResolved((e) => {
        const msg = e.message?.trim() ? e.message : `${e.title}已恢复`;
        toast(msg, "success");
      }),
    [toast],
  );

  useEffect(() => {
    if (demo || !authed) return;
    const onClick = (event: MouseEvent) => {
      if (event.button !== 0) return;
      const previewUrl = containerPreviewHrefFromTarget(event.target);
      if (!previewUrl) return;
      event.preventDefault();
      event.stopPropagation();
      onOpenContainerPreview(previewUrl);
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [authed, demo, onOpenContainerPreview]);
}

export function useFeatureCapabilityProbes(input: {
  demo: boolean;
  userId: string | null;
  signedIn: boolean;
  auth: AuthSession | null;
  authRef: React.RefObject<AuthSession>;
  authed: boolean;
  /** 服务端 /api/me 或登录态下发的 studio 可用性提示；明确 false 时跳过 probeStudio 避免首屏 404。 */
  studioAvailableHint?: boolean;
  toast: ToastFn;
  onDisableChatGptProxy: () => void;
  onOpenContainerPreview: (url: string) => void;
}) {
  const {
    demo,
    userId,
    signedIn,
    auth,
    authRef,
    authed,
    studioAvailableHint,
    toast,
    onDisableChatGptProxy,
    onOpenContainerPreview,
  } = input;
  const [mediaTasksAvailable, setMediaTasksAvailable] = useState<boolean | null>(null);
  const [chatGptProxyEnabled, setChatGptProxyEnabled] = useState(false);
  const [studioAvailable, setStudioAvailable] = useState(false);

  const serverFeatures = useServerFeatures(demo ? null : auth, demo);
  useEffect(() => {
    setTimelineLifecycleServerShadow(serverFeatures.timelineShadow);
  }, [serverFeatures.timelineShadow]);

  useAppEnvironmentEffects({ demo, authed, toast, onOpenContainerPreview });

  const mediaGateEnabled = !demo && signedIn;
  useEffect(() => {
    if (!mediaGateEnabled) {
      setMediaTasksAvailable(null);
      return;
    }
    let cancelled = false;
    api
      .getMediaCapabilities(authRef.current)
      .then((cap) => { if (!cancelled) setMediaTasksAvailable(cap?.available !== false); })
      .catch(() => { if (!cancelled) setMediaTasksAvailable(null); });
    return () => { cancelled = true; };
  }, [mediaGateEnabled, authRef]);

  const resolvedStudioHint =
    studioAvailableHint !== undefined
      ? studioAvailableHint
      : userId
        ? getCachedUserStudioAvailable(userId)
        : undefined;

  useEffect(() => {
    if (demo || !userId || resolvedStudioHint === false) {
      setStudioAvailable(false);
      return;
    }
    let cancelled = false;
    import("./useStudioProviders")
      .then((m) => m.probeStudio(authRef.current))
      .then((view) => { if (!cancelled) setStudioAvailable(view !== null); })
      .catch(() => { if (!cancelled) setStudioAvailable(false); });
    return () => { cancelled = true; };
  }, [demo, userId, authRef, resolvedStudioHint]);

  useEffect(() => {
    if (!mediaGateEnabled) {
      setChatGptProxyEnabled(false);
      onDisableChatGptProxy();
      return;
    }
    let cancelled = false;
    api
      .getChatGptProxyAccess(authRef.current)
      .then((access) => { if (!cancelled) setChatGptProxyEnabled(access.enabled === true); })
      .catch(() => { if (!cancelled) setChatGptProxyEnabled(false); });
    return () => { cancelled = true; };
  }, [mediaGateEnabled, authRef, onDisableChatGptProxy]);

  return { serverFeatures, mediaTasksAvailable, chatGptProxyEnabled, studioAvailable };
}
