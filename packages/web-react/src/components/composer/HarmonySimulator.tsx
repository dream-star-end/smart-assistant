import { useEffect, useRef, useState } from "react";
import { useAuthAccessGeneration } from "../../hooks/useAuthAccessGeneration";
import { useOptionalAuth } from "../../hooks/useProjectScope";
import { fetchAuthenticatedJson } from "../../lib/api/http";
import { defaultPhoneModelForPlatform, type PhoneModelId } from "./PhoneDeviceFrame";
import { SimulatorDock } from "./SimulatorControls";
import { SimulatorScreen, SimulatorStandalonePanel } from "./SimulatorViews";
import { type FrameStatus, type Platform, playVideo, profile } from "./harmonyVideo";
import {
  type Capability,
  type DeviceKey,
  FATAL_LAB_CODES,
  RECONNECT_BACKOFFS_MS,
  SIMULATOR_STAGES,
  type SendToAiFixPayload,
  type SimulatorDiagnostics,
  type SimulatorSession,
  type Snapshot,
  buildAiFixPrompt,
  buildCommandBody,
  captureSimulatorScreenshot,
  deriveSimulatorStatus,
  formatDiagnosticsReason,
  formatSimulatorError,
  isTransientPollError,
  normalizeDiagnostics,
  probeSimulatorAvailability,
} from "./simulatorHelpers";
import { clearLongPressTimer, useSimulatorInput } from "./useSimulatorInput";

type Props = {
  platform?: Platform;
  embedded?: boolean;
  requestId?: string;
  projectDigest?: string;
  phoneModel?: PhoneModelId;
  expanded?: boolean;
  autoStart?: boolean;
  autoEnable?: boolean;
  openNonce?: number;
  replaceExisting?: boolean;
  onActive?: (active: boolean) => void;
  onBuildCurrent?: () => void;
  onReturnDemo?: () => void;
  onSendToAiFix?: (payload: SendToAiFixPayload) => void;
};

/** A keyed mount owns one platform. Never reuse a token or consent on a tab change. */
export function DeviceSimulator({
  embedded = false,
  platform = "harmony",
  requestId,
  projectDigest,
  phoneModel,
  expanded = false,
  autoStart = false,
  autoEnable = false,
  openNonce = 0,
  replaceExisting = false,
  onActive,
  onBuildCurrent,
  onReturnDemo,
  onSendToAiFix,
}: Props) {
  const { settings, path, name, width, height } = profile(platform);
  const native = platform !== "harmony";
  const identified = native || projectDigest !== undefined;
  const activePhoneModel = phoneModel ?? defaultPhoneModelForPlatform(platform);

  const [target, setTarget] = useState<Capability>();
  const [retry, setRetry] = useState(0);
  const [log, setLog] = useState<string[]>([]);
  const [showLogs, setShowLogs] = useState(false);
  const [diagnostics, setDiagnostics] = useState<SimulatorDiagnostics | null>(null);
  const [sendingFix, setSendingFix] = useState(false);
  const record = (event: string) => setLog((old) => [...old.slice(-8), event]);

  const auth = useOptionalAuth();
  const generation = useAuthAccessGeneration(auth);
  const job = useRef<SimulatorSession | null>(null);
  const handled = useRef<string | undefined>(undefined);
  const canvas = useRef<HTMLCanvasElement>(null);
  const mountedRef = useRef(true);
  const loadedSrcRef = useRef("");
  const autoStartedKeyRef = useRef<string | null>(null);
  const lastScreenshotRef = useRef<File | undefined>(undefined);
  const lastReasonRef = useRef("");

  const [video, setVideo] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [hasVideoFrame, setHasVideoFrame] = useState(false);
  const [available, setAvailable] = useState(false);
  const [active, setActive] = useState(false);
  const [manualStopped, setManualStopped] = useState(false);
  const [userReadOnly, setUserReadOnly] = useState(false);
  const [state, setState] = useState<Snapshot>();
  const [picture, setPicture] = useState<{ seq: number; src: string }>();
  const [displayed, setDisplayed] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [stale, setStale] = useState(false);
  const [visible, setVisible] = useState(() => document.visibilityState !== "hidden");
  const [bootElapsedSec, setBootElapsedSec] = useState(0);

  const fresh = !stale && state?.fresh && (streaming || (!!picture && displayed === state.seq));
  const touch = !!(fresh && state?.enabled && !busy && !state.pending);
  const hasVisualFrame = streaming ? hasVideoFrame : !!picture;

  const input = useSimulatorInput({
    platform,
    width,
    height,
    touch,
    expanded,
    jobRef: job,
    mountedRef,
    command,
  });

  useEffect(() => {
    if (openNonce > 0) setManualStopped(false);
  }, [openNonce]);

  useEffect(() => {
    let current = true;
    if (job.current && job.current.epoch === auth?.snapshot().epoch) return;
    setTarget(undefined);
    setNotice("");
    setAvailable(false);
    setVideo(false);
    if (!auth) {
      setNotice("请先登录已授权的个人版账号。");
      return;
    }
    void probeSimulatorAvailability({
      auth,
      platform,
      path,
      name,
      identified,
      embedded,
      projectDigest,
    })
      .then((res) => {
        if (!current || job.current) return;
        setVideo(res.video);
        setAvailable(res.ok);
        setTarget(res.target);
        setNotice(res.notice);
      })
      .catch((e) => {
        if (current && !job.current) setNotice(formatSimulatorError(e));
      });
    return () => {
      current = false;
    };
  }, [auth, generation, retry, platform, projectDigest, identified, name, path, embedded]);

  function send<T>(s: SimulatorSession, op: string, extra = {}, customTimeoutMs?: number) {
    if (!auth || s.epoch !== auth.snapshot().epoch) return Promise.reject(new Error("expired"));
    const timeoutMs = customTimeoutMs ?? (op === "start" || op === "video" ? 15000 : 12000);
    return fetchAuthenticatedJson<T>(auth, path, {
      method: "POST",
      cache: "no-store",
      body: JSON.stringify({ id: s.id, op, ...extra }),
      signal: AbortSignal.timeout(timeoutMs),
      keepalive: op === "stop",
    });
  }

  async function fetchDiagnostics(s: SimulatorSession): Promise<SimulatorDiagnostics | null> {
    try {
      const normalized = normalizeDiagnostics(await send(s, "diagnostics", {}, 3500));
      if (normalized && mountedRef.current) setDiagnostics(normalized);
      return normalized;
    } catch {
      return null;
    }
  }

  function scheduleSessionTimer(s: SimulatorSession, fn: () => void, delayMs: number) {
    if (s.timer !== undefined) window.clearTimeout(s.timer);
    s.timer = undefined;
    if (!mountedRef.current || job.current !== s) return;
    s.timer = window.setTimeout(() => {
      s.timer = undefined;
      if (mountedRef.current && job.current === s) fn();
    }, delayMs);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      input.clearRippleTimer();
    };
  }, []);

  function stop(s: SimulatorSession, reason = "", userInitiated = false) {
    if (job.current !== s) return;
    job.current = null;
    onActive?.(false);
    s.stream?.abort();
    if (s.timer !== undefined) window.clearTimeout(s.timer);
    if (s.reconnectTimer !== undefined) window.clearTimeout(s.reconnectTimer);
    s.timer = undefined;
    s.reconnectTimer = undefined;
    clearLongPressTimer(s);
    input.clearRippleTimer();
    void send(s, "stop").catch(() => undefined);
    loadedSrcRef.current = "";
    lastReasonRef.current = reason;
    if (!mountedRef.current) return;
    record("已断开并释放设备");
    setStreaming(false);
    setHasVideoFrame(false);
    setPicture(undefined);
    setDisplayed(0);
    setState(undefined);
    setActive(false);
    setBusy(false);
    setStale(false);
    input.clearRipple();
    if (userInitiated) setManualStopped(true);
    setNotice(reason);
  }

  async function stopWithDiagnostics(s: SimulatorSession, err: unknown, fallback?: string) {
    if (job.current !== s) return;
    if (hasVisualFrame) {
      const snap = await captureSimulatorScreenshot(streaming, canvas.current, picture?.src);
      if (snap) lastScreenshotRef.current = snap;
    }
    const diag = await fetchDiagnostics(s);
    if (job.current !== s) return;
    stop(s, formatDiagnosticsReason(diag, fallback ?? formatSimulatorError(err)));
  }

  useEffect(() => {
    const s = job.current;
    if (s && s.epoch !== auth?.snapshot().epoch) stop(s, "登录状态已变更，请重新启动。");
  }, [generation, auth]);

  useEffect(() => {
    const close = () => {
      if (job.current) stop(job.current);
    };
    const blur = () => {
      if (!embedded && job.current) stop(job.current, "窗口失焦，已请求释放设备。");
    };
    const hidden = () => {
      const next = document.visibilityState !== "hidden";
      setVisible(next);
      if (!embedded && !next) {
        blur();
        return;
      }
      if (embedded && next && job.current) {
        if (!job.current.stream) {
          if (job.current.timer !== undefined) {
            window.clearTimeout(job.current.timer);
            job.current.timer = undefined;
          }
          void refresh(job.current);
        } else {
          job.current.renewNow?.();
        }
      }
    };
    window.addEventListener("pagehide", close);
    window.addEventListener("blur", blur);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("pagehide", close);
      window.removeEventListener("blur", blur);
      document.removeEventListener("visibilitychange", hidden);
      close();
    };
  }, [auth, embedded]);

  useEffect(() => {
    if (!active || hasVisualFrame) {
      setBootElapsedSec(0);
      return;
    }
    const tick = () => {
      const started = job.current?.startedAt;
      if (started) setBootElapsedSec(Math.max(0, Math.floor((Date.now() - started) / 1000)));
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [active, hasVisualFrame]);

  useEffect(() => {
    if (!picture) return;
    const timer = window.setTimeout(() => setStale(true), state?.pending ? 12000 : 9000);
    return () => window.clearTimeout(timer);
  }, [picture, state?.pending]);

  function decoded(s: SimulatorSession, next: FrameStatus) {
    if (job.current !== s) return;
    if (next.fresh) {
      s.seq = next.seq;
      s.drawn = performance.now();
      setHasVideoFrame(true);
      setStale(false);
      if (s.streamErrors > 0) {
        s.streamErrors = 0;
        setNotice("");
        record("视频流已恢复");
      }
      if (!s.sent && s.awaitingGesture && !next.pending) {
        s.awaitingGesture = false;
        record(next.enabled ? "设备已响应，画面已更新" : "操作已过期，请重试");
        if (!next.enabled) setNotice("画面已变化，请重试。");
      }
    }
    if (!s.sent) {
      setState((old) =>
        old &&
        old.stage === next.stage &&
        old.pending === next.pending &&
        old.enabled === next.enabled &&
        old.fresh === next.fresh &&
        Math.ceil(old.remaining / 60000) === Math.ceil(next.remaining / 60000)
          ? old
          : next,
      );
    }
  }

  async function stream(s: SimulatorSession) {
    if (!s.stream || !auth) return;
    const renew = async () => {
      if (!mountedRef.current || job.current !== s) return;
      try {
        await send(s, "renew", { seq: s.seq });
        if (!mountedRef.current || job.current !== s) return;
        if (s.pollErrors > 0) {
          s.pollErrors = 0;
          if (s.streamErrors === 0) setNotice("");
        }
        scheduleSessionTimer(s, () => void renew(), 12000);
      } catch (e) {
        if (!mountedRef.current || job.current !== s) return;
        if (isTransientPollError(e) && s.pollErrors < 3) {
          s.pollErrors += 1;
          setNotice("连接波动，正在重连…");
          const backoff = s.pollErrors === 1 ? 1500 : s.pollErrors === 2 ? 3000 : 5000;
          scheduleSessionTimer(s, () => void renew(), backoff);
          return;
        }
        void stopWithDiagnostics(s, e);
      }
    };
    s.renewNow = () => {
      if (s.timer !== undefined) {
        window.clearTimeout(s.timer);
        s.timer = undefined;
      }
      void renew();
    };
    scheduleSessionTimer(s, () => void renew(), 12000);

    while (mountedRef.current && job.current === s) {
      const attemptAbort: AbortController =
        s.streamErrors === 0 && s.stream ? s.stream : new AbortController();
      s.stream = attemptAbort;
      try {
        await playVideo(
          auth,
          s.id,
          attemptAbort,
          () => canvas.current,
          (status) => decoded(s, status),
          platform,
          embedded,
        );
      } catch (err) {
        if (!mountedRef.current || job.current !== s) return;
        if (auth.snapshot().epoch !== s.epoch) {
          stop(s, "登录状态已变更，请重新启动。");
          return;
        }
        const code = (err as { code?: string })?.code;
        const fatal = Boolean(
          (code && FATAL_LAB_CODES.has(code)) || (!embedded && document.visibilityState === "hidden"),
        );
        if (!fatal && s.streamErrors < RECONNECT_BACKOFFS_MS.length) {
          const delay = RECONNECT_BACKOFFS_MS[s.streamErrors]!;
          s.streamErrors += 1;
          setNotice("连接波动，正在重连…");
          record(`连接波动，正在第 ${s.streamErrors} 次重连`);
          await new Promise<void>((resolve) => {
            s.reconnectTimer = window.setTimeout(() => {
              s.reconnectTimer = undefined;
              resolve();
            }, delay);
          });
          if (!mountedRef.current || job.current !== s) return;
          continue;
        }
        await stopWithDiagnostics(s, err, "视频已断开或应用已退出，可点击重新连接。");
        return;
      }
    }
  }

  async function refresh(s: SimulatorSession) {
    if (job.current !== s) return;
    try {
      if ((embedded || document.visibilityState !== "hidden") && !s.sent) {
        const revision = s.revision;
        const next = await send<Snapshot>(s, "poll", { seq: s.seq });
        if (job.current !== s) return;
        if (s.pollErrors > 0) {
          s.pollErrors = 0;
          setNotice("");
        }
        if (s.revision === revision && !s.sent && !s.gesture) {
          if (s.awaitingGesture && !next.pending && next.fresh) {
            s.awaitingGesture = false;
            record(next.enabled ? "设备已响应，画面已更新" : "操作已过期，请重试");
            if (!next.enabled) setNotice("画面已变化，请重试。");
          }
          setState(next);
          if (!next.fresh && !next.pending && !s.awaitingGesture) {
            setPicture(undefined);
            setDisplayed(0);
            loadedSrcRef.current = "";
          } else if (next.png && next.seq > s.seq) {
            s.seq = next.seq;
            const nextSrc = "data:image/png;base64," + next.png;
            setPicture({ seq: next.seq, src: nextSrc });
            if (loadedSrcRef.current === nextSrc) setDisplayed(next.seq);
            setStale(false);
          }
        }
      }
      scheduleSessionTimer(s, () => void refresh(s), s.seq ? 500 : 1400);
    } catch (e) {
      if (job.current !== s) return;
      if (isTransientPollError(e) && s.pollErrors < 3) {
        s.pollErrors += 1;
        setNotice("连接波动，正在重连…");
        const backoff = RECONNECT_BACKOFFS_MS[s.pollErrors - 1] ?? 3500;
        scheduleSessionTimer(s, () => void refresh(s), backoff);
        return;
      }
      void stopWithDiagnostics(s, e);
    }
  }

  async function start() {
    if (!auth || !available || job.current || (!embedded && document.visibilityState === "hidden")) {
      return;
    }
    if (
      projectDigest !== undefined &&
      (platform === "ios" || target?.platform !== platform || target.digest !== projectDigest)
    ) {
      return;
    }
    const id = Array.from(crypto.getRandomValues(new Uint8Array(24)), (n) =>
      n.toString(16).padStart(2, "0"),
    ).join("");
    const s: SimulatorSession = {
      id,
      epoch: auth.snapshot().epoch,
      seq: 0,
      revision: 0,
      sent: false,
      pollErrors: 0,
      streamErrors: 0,
      startedAt: Date.now(),
    };
    job.current = s;
    lastScreenshotRef.current = undefined;
    lastReasonRef.current = "";
    setDiagnostics(null);
    setManualStopped(false);
    setUserReadOnly(false);
    setNotice("");
    setActive(true);
    onActive?.(true);
    record("已连接模拟器");
    try {
      if (video) {
        s.stream = new AbortController();
        setStreaming(true);
      }
      const startBody: Record<string, unknown> = identified
        ? { approvedDigest: target?.digest, projectDigest }
        : {};
      if (replaceExisting) startBody.replace = true;
      await send(s, video ? "video" : "start", startBody);
      if (job.current !== s) {
        void send(s, "stop").catch(() => undefined);
        return;
      }
      if (s.stream) void stream(s);
      else await refresh(s);
    } catch (e) {
      stop(s, formatSimulatorError(e));
    }
  }

  const autoStartKey = `${openNonce}:${platform}:${projectDigest ?? ""}`;
  useEffect(() => {
    if (!available || !visible || job.current || manualStopped) return;
    if (autoStart) {
      if (autoStartedKeyRef.current === autoStartKey) return;
      autoStartedKeyRef.current = autoStartKey;
      void start();
      return;
    }
    if (projectDigest !== undefined || !requestId || handled.current === requestId) return;
    handled.current = requestId;
    void start();
  }, [autoStart, autoStartKey, requestId, available, visible, projectDigest, manualStopped]);

  useEffect(() => {
    if (!autoEnable || userReadOnly || !active || !fresh) return;
    if (state?.stage !== "ready" || state.enabled || state.pending || busy) return;
    void command("enable");
  }, [autoEnable, userReadOnly, active, fresh, state?.stage, state?.enabled, state?.pending, busy]);

  useEffect(() => {
    if (state?.stage) record(SIMULATOR_STAGES[state.stage]);
  }, [state?.stage]);

  async function command(
    op: "enable" | "disable" | "tap" | "swipe" | "longpress" | "back" | "text" | "key",
    payload?: { points?: number[]; seq?: number; text?: string; key?: DeviceKey },
  ): Promise<boolean> {
    const s = job.current;
    if (
      !s ||
      s.sent ||
      document.visibilityState === "hidden" ||
      (op !== "disable" && (op === "enable" ? !fresh : !touch))
    ) {
      return false;
    }
    if (s.stream && op !== "disable" && (!s.drawn || performance.now() - s.drawn > 4500)) {
      return false;
    }
    if (op === "text" && !payload?.text) return false;
    s.revision++;
    s.sent = true;
    clearLongPressTimer(s);
    s.gesture = undefined;
    setBusy(true);
    setNotice("");
    const toggle = op === "enable" || op === "disable";
    const body = buildCommandBody(op, s.seq, payload);
    try {
      await send(s, op, body);
      if (job.current === s) {
        s.awaitingGesture = !toggle;
        setState((v) => v && (toggle ? { ...v, enabled: op === "enable" } : { ...v, pending: true }));
      }
      return true;
    } catch (e) {
      const code = (e as { code?: string })?.code;
      if (job.current === s && (code === "FRAME_CHANGED" || code === "LAB_LOCKED")) {
        setNotice("画面已更新，请重试。");
        setStale(true);
      } else {
        void stopWithDiagnostics(s, e);
      }
      return false;
    } finally {
      if (job.current === s) {
        s.sent = false;
        setBusy(false);
      }
    }
  }

  async function handleSendToAiFix() {
    if (!onSendToAiFix || sendingFix) return;
    setSendingFix(true);
    try {
      const s = job.current;
      const screenshotFile = hasVisualFrame
        ? (await captureSimulatorScreenshot(streaming, canvas.current, picture?.src)) ??
          lastScreenshotRef.current
        : lastScreenshotRef.current;
      const diag = s ? (await fetchDiagnostics(s)) ?? diagnostics : diagnostics;
      const text = buildAiFixPrompt({
        platformName: name,
        appName: target?.app,
        reason: !active ? lastReasonRef.current || notice : undefined,
        diagnostics: diag,
        fallbackLogs: log,
      });
      onSendToAiFix({ text, screenshotFile });
    } finally {
      if (mountedRef.current) setSendingFix(false);
    }
  }

  const { status, statusTone, currentStage, progressPct } = deriveSimulatorStatus({
    active,
    state,
    busy,
    fresh: Boolean(fresh),
  });

  const screenNode = (
    <SimulatorScreen
      platform={platform}
      name={name}
      width={width}
      height={height}
      codedWidth={settings.codedWidth!}
      codedHeight={settings.codedHeight!}
      phoneModel={activePhoneModel}
      expanded={expanded}
      embedded={embedded}
      streaming={streaming}
      hasVideoFrame={hasVideoFrame}
      hasVisualFrame={hasVisualFrame}
      touch={touch}
      active={active}
      available={available}
      hasAuth={Boolean(auth)}
      status={status}
      notice={notice}
      currentStage={currentStage}
      progressPct={progressPct}
      bootElapsedSec={bootElapsedSec}
      projectDigest={projectDigest}
      picture={picture}
      tapRipple={input.tapRipple}
      canvasRef={canvas}
      diagnostics={diagnostics}
      hasLastScreenshot={Boolean(lastScreenshotRef.current)}
      sendingFix={sendingFix}
      onImageLoad={(seq, src) => {
        loadedSrcRef.current = src;
        setDisplayed(seq);
      }}
      onImageError={() => {
        if (job.current) stop(job.current, "画面校验失败，已断开。");
      }}
      onPointerDown={input.down}
      onPointerMove={input.move}
      onPointerUp={input.up}
      onWheel={input.handleWheel}
      onKeyDown={input.handleScreenKeyDown}
      onCancelGesture={input.cancelGesture}
      onStart={() => void start()}
      onRetry={() => setRetry((n) => n + 1)}
      onReturnDemo={onReturnDemo}
      onSendToAiFix={onSendToAiFix ? () => void handleSendToAiFix() : undefined}
    />
  );

  if (embedded) {
    const shortDigest = target?.digest ? target.digest.slice(0, 12) : projectDigest?.slice(0, 12);
    const canSendFix = Boolean(
      onSendToAiFix && (hasVisualFrame || notice || diagnostics || lastScreenshotRef.current),
    );
    return (
      <section
        className="flex min-w-0 flex-col items-center gap-2 text-body"
        aria-label={"应用开发" + name + "预览"}
        data-testid={"app-mode-" + platform + "-preview"}
      >
        {screenNode}
        {notice && hasVisualFrame && (
          <p role="alert" className="text-center text-caption text-warning-fg">
            {notice}
          </p>
        )}
        <SimulatorDock
          platform={platform}
          active={active}
          touch={touch}
          busy={busy}
          fresh={Boolean(fresh)}
          enabled={Boolean(state?.enabled)}
          pending={Boolean(state?.pending)}
          readyRemainingMs={state?.stage === "ready" ? state.remaining : undefined}
          status={status}
          statusTone={statusTone}
          appName={target?.app}
          shortDigest={shortDigest}
          projectDigest={projectDigest}
          diagnostics={diagnostics}
          localLogs={log}
          showLogs={showLogs}
          sendingFix={sendingFix}
          canSendFix={canSendFix}
          onBack={() => void command("back")}
          onKey={(key) => void command("key", { key })}
          onSendText={(text) => command("text", { text })}
          onSendToAiFix={onSendToAiFix ? () => void handleSendToAiFix() : undefined}
          onToggleReadOnly={() => {
            const nextReadOnly = !!state?.enabled;
            setUserReadOnly(nextReadOnly);
            void command(nextReadOnly ? "disable" : "enable");
          }}
          onRetry={() => setRetry((n) => n + 1)}
          onBuildCurrent={onBuildCurrent}
          onReturnDemo={onReturnDemo}
          onToggleLogs={() => {
            const next = !showLogs;
            setShowLogs(next);
            if (next && job.current) void fetchDiagnostics(job.current);
          }}
          onRefreshDiagnostics={() => {
            if (job.current) void fetchDiagnostics(job.current);
          }}
          onStop={() => job.current && stop(job.current, "", true)}
        />
      </section>
    );
  }

  return (
    <section
      className="grid min-w-0 gap-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]"
      aria-label="鸿蒙模拟器"
    >
      <div className="oc-surface-recessed grid min-w-0 place-items-center rounded-2xl p-3">
        {screenNode}
      </div>
      <SimulatorStandalonePanel
        platform={platform}
        native={native}
        identified={identified}
        video={video}
        codedWidth={settings.codedWidth!}
        codedHeight={settings.codedHeight!}
        status={status}
        notice={notice}
        state={state}
        target={target}
        projectDigest={projectDigest}
        available={available}
        active={active}
        hasAuth={Boolean(auth)}
        busy={busy}
        fresh={Boolean(fresh)}
        touch={touch}
        onRetry={() => setRetry((n) => n + 1)}
        onStart={() => void start()}
        onToggleEnable={() => void command(state?.enabled ? "disable" : "enable")}
        onBack={() => void command("back")}
        onStop={() => job.current && stop(job.current, "已断开并请求释放设备。", true)}
      />
    </section>
  );
}

export function HarmonySimulator() {
  return <DeviceSimulator />;
}
