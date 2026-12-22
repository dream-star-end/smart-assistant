import { ArrowLeft, MoreHorizontal, Play, RefreshCw, Smartphone } from "lucide-react";
import { useEffect, useRef, useState, type PointerEvent } from "react";
import { useAuthAccessGeneration } from "../../hooks/useAuthAccessGeneration";
import { useOptionalAuth } from "../../hooks/useProjectScope";
import { fetchAuthenticatedJson } from "../../lib/api/http";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  IconButton,
  Spinner,
  StatusDot,
} from "../ui";
import {
  PhoneDeviceFrame,
  defaultPhoneModelForPlatform,
  type PhoneModelId,
} from "./PhoneDeviceFrame";
import { type FrameStatus, type Platform, playVideo, profile, supportsVideo } from "./harmonyVideo";

const stages = {
  allocating: "正在准备实例",
  image: "正在校验测试包",
  boot: "正在启动系统",
  install: "正在安装应用",
  launch: "正在打开应用",
  ready: "已就绪",
} as const;

const stageProgress: Record<keyof typeof stages, number> = {
  allocating: 14,
  image: 28,
  boot: 52,
  install: 76,
  launch: 90,
  ready: 100,
};

type Snapshot = FrameStatus & { png?: string };
type Point = [number, number];
type TapRipple = { id: number; xPct: number; yPct: number };
type Session = {
  id: string;
  epoch: number;
  seq: number;
  timer?: number;
  sent: boolean;
  stream?: AbortController;
  drawn?: number;
  awaitingGesture?: boolean;
  revision: number;
  pollErrors: number;
  startedAt: number;
  renewNow?: () => void;
  gesture?: { id: number; seq: number; start: Point };
};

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
  onActive?: (active: boolean) => void;
  onBuildCurrent?: () => void;
  onReturnDemo?: () => void;
};

type Capability = {
  available: boolean;
  video?: boolean;
  platform?: string;
  setup?: string;
  app?: string;
  digest?: string;
};

function point(e: PointerEvent<HTMLElement>, platform: Platform): Point | undefined {
  const { width, height } = profile(platform);
  const b = e.currentTarget.getBoundingClientRect();
  if (b.width <= 0 || b.height <= 0) return;
  const x = Math.floor(((e.clientX - b.left) * width) / b.width);
  const y = Math.floor(((e.clientY - b.top) * height) / b.height);
  if (x >= 0 && x < width && y >= 0 && y < height) return [x, y];
}

const FATAL_LAB_CODES = new Set([
  "LAB_BUSY",
  "LAB_ENDED",
  "LAB_FORBIDDEN",
  "LAB_ARTIFACT_CHANGED",
  "LAB_UNAVAILABLE",
  "INVALID_LAB_REQUEST",
  "INVALID_DEVICE_REQUEST",
  "UNAUTHORIZED",
]);

function isTransientPollError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: string; status?: number; message?: string };
  if (err.message === "expired") return false;
  if (err.code && FATAL_LAB_CODES.has(err.code)) return false;
  if (typeof err.status === "number" && err.status >= 400 && err.status < 500) return false;
  return true;
}

function formatElapsed(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function message(error: unknown) {
  switch ((error as { code?: string })?.code) {
    case "LAB_BUSY":
      return "设备正在使用或释放中，请稍后再试。";
    case "LAB_ENDED":
      return "设备已释放。节点保护、断开连接或超时都会结束会话。";
    case "LAB_FORBIDDEN":
      return "仅已授权的个人版机主可用。";
    case "LAB_ARTIFACT_CHANGED":
      return "测试包已更换，请重新检测并确认。";
    case "LAB_UNAVAILABLE":
      return "模拟器节点未就绪，请重新检测。";
    default:
      return "无法连接模拟器，已停止本窗口的操作。";
  }
}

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
  onActive,
  onBuildCurrent,
  onReturnDemo,
}: Props) {
  const { settings, path, name, width, height } = profile(platform);
  const native = platform !== "harmony";
  const identified = native || projectDigest !== undefined;
  const activePhoneModel = phoneModel ?? defaultPhoneModelForPlatform(platform);

  const [target, setTarget] = useState<Capability>();
  const [retry, setRetry] = useState(0);
  const [log, setLog] = useState<string[]>([]);
  const [showLogs, setShowLogs] = useState(false);
  const record = (event: string) => setLog((old) => [...old.slice(-5), event]);

  const auth = useOptionalAuth();
  const generation = useAuthAccessGeneration(auth);
  const job = useRef<Session | null>(null);
  const handled = useRef<string | undefined>(undefined);
  const canvas = useRef<HTMLCanvasElement>(null);
  const rippleId = useRef(0);
  const rippleTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const loadedSrcRef = useRef("");
  const autoStartedKeyRef = useRef<string | null>(null);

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
  const [tapRipple, setTapRipple] = useState<TapRipple | null>(null);
  const [bootElapsedSec, setBootElapsedSec] = useState(0);

  const fresh = !stale && state?.fresh && (streaming || (!!picture && displayed === state.seq));
  const touch = !!(fresh && state?.enabled && !busy && !state.pending);
  const hasVisualFrame = streaming ? hasVideoFrame : !!picture;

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
    void fetchAuthenticatedJson<Capability>(auth, path, {
      method: "POST",
      cache: "no-store",
      signal: AbortSignal.timeout(12000),
      body: JSON.stringify({ op: "availability", projectDigest }),
    })
      .then(async (data) => {
        const canPlay = !!data.video && (await supportsVideo(platform));
        if (!current || job.current) return;
        if (projectDigest !== undefined && (platform === "ios" || data.digest !== projectDigest)) {
          setNotice("当前项目测试包未就绪或已变化，请重新检测或构建。");
          return;
        }
        const ok =
          data.available === true &&
          (!identified ||
            (data.platform === platform &&
              typeof data.app === "string" &&
              data.app.length <= 200 &&
              /^[a-zA-Z][\w-]*(?:\.[\w-]+)+$/.test(data.app) &&
              typeof data.digest === "string" &&
              /^[a-f0-9]{64}$/.test(data.digest)));
        setVideo(ok && canPlay);
        setAvailable(ok);
        setTarget(data);
        setNotice(ok ? "" : data.setup || "尚未配置" + name + "模拟器节点。");
      })
      .catch((e) => {
        if (current && !job.current) setNotice(message(e));
      });
    return () => {
      current = false;
    };
  }, [auth, generation, retry, platform, projectDigest, identified, name, path]);

  function send<T>(s: Session, op: string, extra = {}) {
    if (!auth || s.epoch !== auth.snapshot().epoch) return Promise.reject(new Error("expired"));
    const timeoutMs = op === "start" || op === "video" ? 15000 : 12000;
    return fetchAuthenticatedJson<T>(auth, path, {
      method: "POST",
      cache: "no-store",
      body: JSON.stringify({ id: s.id, op, ...extra }),
      signal: AbortSignal.timeout(timeoutMs),
      keepalive: op === "stop",
    });
  }

  function clearRippleTimer() {
    if (rippleTimerRef.current !== null) {
      window.clearTimeout(rippleTimerRef.current);
      rippleTimerRef.current = null;
    }
  }

  function scheduleSessionTimer(s: Session, fn: () => void, delayMs: number) {
    if (s.timer !== undefined) {
      window.clearTimeout(s.timer);
      s.timer = undefined;
    }
    if (!mountedRef.current || job.current !== s) return;
    s.timer = window.setTimeout(() => {
      s.timer = undefined;
      if (!mountedRef.current || job.current !== s) return;
      fn();
    }, delayMs);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (rippleTimerRef.current !== null) {
        window.clearTimeout(rippleTimerRef.current);
        rippleTimerRef.current = null;
      }
    };
  }, []);

  function stop(s: Session, reason = "", userInitiated = false) {
    if (job.current !== s) return;
    job.current = null;
    onActive?.(false);
    s.stream?.abort();
    if (s.timer !== undefined) {
      window.clearTimeout(s.timer);
      s.timer = undefined;
    }
    clearRippleTimer();
    void send(s, "stop").catch(() => undefined);
    loadedSrcRef.current = "";
    if (!mountedRef.current) return;
    record("已请求释放");
    setStreaming(false);
    setHasVideoFrame(false);
    setPicture(undefined);
    setDisplayed(0);
    setState(undefined);
    setActive(false);
    setBusy(false);
    setStale(false);
    setTapRipple(null);
    if (userInitiated) setManualStopped(true);
    setNotice(reason);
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
      // Returning to an embedded preview tab after background timer throttling:
      // immediately refresh heartbeat instead of waiting for a throttled timer.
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

  // Track elapsed boot time while starting so the user has clear live feedback.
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

  // Only mark stale if no fresh frame arrives for 9s (gives tap/swipe round-trips headroom without blanking).
  useEffect(() => {
    if (!picture) return;
    const timer = window.setTimeout(() => setStale(true), state?.pending ? 12000 : 9000);
    return () => window.clearTimeout(timer);
  }, [picture, state?.pending]);

  function decoded(s: Session, next: FrameStatus) {
    if (job.current !== s) return;
    if (next.fresh) {
      s.seq = next.seq;
      s.drawn = performance.now();
      setHasVideoFrame(true);
      setStale(false);
      if (!s.sent && s.awaitingGesture && !next.pending) {
        s.awaitingGesture = false;
        record(next.enabled ? "设备已响应，画面已更新" : "设备拒绝了过期手势");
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

  async function stream(s: Session) {
    if (!s.stream || !auth) return;
    const renew = async () => {
      if (!mountedRef.current || job.current !== s) return;
      try {
        await send(s, "renew", { seq: s.seq });
        if (!mountedRef.current || job.current !== s) return;
        if (s.pollErrors > 0) {
          s.pollErrors = 0;
          setNotice("");
        }
        scheduleSessionTimer(s, () => void renew(), 12000);
      } catch (e) {
        if (!mountedRef.current || job.current !== s) return;
        if (isTransientPollError(e) && s.pollErrors < 3) {
          s.pollErrors += 1;
          setNotice("网络波动，正在重连…");
          const backoff = s.pollErrors === 1 ? 1500 : s.pollErrors === 2 ? 3000 : 5000;
          scheduleSessionTimer(s, () => void renew(), backoff);
          return;
        }
        stop(s, message(e));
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
    try {
      await playVideo(
        auth,
        s.id,
        s.stream,
        () => canvas.current,
        (status) => decoded(s, status),
        platform,
        embedded,
      );
    } catch {
      stop(s, "视频已断开或应用已离开前台，设备已请求释放。");
    }
  }

  async function refresh(s: Session) {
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
            record(next.enabled ? "设备已响应，画面已更新" : "设备拒绝了过期手势");
            if (!next.enabled) setNotice("画面已变化，请重试。");
          }
          setState(next);
          // Keep the last painted frame visible during pending tap/swipe transitions to eliminate black flashes.
          // Touch input remains strictly gated on `fresh && !pending`.
          if (!next.fresh && !next.pending && !s.awaitingGesture) {
            setPicture(undefined);
            setDisplayed(0);
            loadedSrcRef.current = "";
          } else if (next.png && next.seq > s.seq) {
            s.seq = next.seq;
            const nextSrc = "data:image/png;base64," + next.png;
            setPicture({ seq: next.seq, src: nextSrc });
            if (loadedSrcRef.current === nextSrc) {
              setDisplayed(next.seq);
            }
            setStale(false);
          }
        }
      }
      scheduleSessionTimer(s, () => void refresh(s), s.seq ? 500 : 1400);
    } catch (e) {
      if (job.current !== s) return;
      if (isTransientPollError(e) && s.pollErrors < 3) {
        s.pollErrors += 1;
        setNotice("网络波动，正在重连…");
        const backoff = s.pollErrors === 1 ? 1000 : s.pollErrors === 2 ? 2000 : 3500;
        scheduleSessionTimer(s, () => void refresh(s), backoff);
        return;
      }
      stop(s, message(e));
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
    const s: Session = {
      id,
      epoch: auth.snapshot().epoch,
      seq: 0,
      revision: 0,
      sent: false,
      pollErrors: 0,
      startedAt: Date.now(),
    };
    job.current = s;
    setManualStopped(false);
    setUserReadOnly(false);
    setNotice("");
    setActive(true);
    onActive?.(true);
    record("已申请独占设备");
    try {
      if (video) {
        s.stream = new AbortController();
        setStreaming(true);
      }
      await send(
        s,
        video ? "video" : "start",
        identified ? { approvedDigest: target?.digest, projectDigest } : {},
      );
      if (job.current !== s) {
        void send(s, "stop").catch(() => undefined);
        return;
      }
      if (s.stream) {
        void stream(s);
      } else {
        await refresh(s);
      }
    } catch (e) {
      stop(s, message(e));
    }
  }

  // Auto-start once per open/reopen in embedded right-sidebar preview (never loops after error or timeout).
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

  // Auto-enable interactive touch on first ready frame in embedded preview unless user explicitly chose read-only.
  useEffect(() => {
    if (!autoEnable || userReadOnly || !active || !fresh) return;
    if (state?.stage !== "ready" || state.enabled || state.pending || busy) return;
    void command("enable");
  }, [autoEnable, userReadOnly, active, fresh, state?.stage, state?.enabled, state?.pending, busy]);

  useEffect(() => {
    if (state?.stage) record(stages[state.stage]);
  }, [state?.stage]);

  async function command(
    op: "enable" | "disable" | "tap" | "swipe" | "back",
    points: number[] = [],
    seq?: number,
  ) {
    const s = job.current;
    if (
      !s ||
      s.sent ||
      document.visibilityState === "hidden" ||
      (op !== "disable" && (op === "enable" ? !fresh : !touch))
    ) {
      return;
    }
    if (s.stream && op !== "disable" && (!s.drawn || performance.now() - s.drawn > 2100)) return;
    s.revision++;
    s.sent = true;
    s.gesture = undefined;
    setBusy(true);
    setNotice("");
    const toggle = op === "enable" || op === "disable";
    try {
      await send(
        s,
        op,
        op === "disable" ? {} : toggle ? { seq: s.seq } : { seq: seq ?? s.seq, points },
      );
      if (job.current === s) s.awaitingGesture = !toggle;
      if (job.current === s) {
        setState((v) => v && (toggle ? { ...v, enabled: op === "enable" } : { ...v, pending: true }));
      }
    } catch (e) {
      const code = (e as { code?: string })?.code;
      if (job.current === s && (code === "FRAME_CHANGED" || code === "LAB_LOCKED")) {
        setNotice("画面已更新，请重试。");
        setStale(true);
      } else {
        stop(s, message(e));
      }
    } finally {
      if (job.current === s) {
        s.sent = false;
        setBusy(false);
      }
    }
  }

  function triggerRipple(e: PointerEvent<HTMLElement>) {
    const b = e.currentTarget.getBoundingClientRect();
    if (b.width <= 0 || b.height <= 0) return;
    const xPct = Math.max(0, Math.min(100, ((e.clientX - b.left) / b.width) * 100));
    const yPct = Math.max(0, Math.min(100, ((e.clientY - b.top) / b.height) * 100));
    const id = ++rippleId.current;
    clearRippleTimer();
    setTapRipple({ id, xPct, yPct });
    rippleTimerRef.current = window.setTimeout(() => {
      rippleTimerRef.current = null;
      if (!mountedRef.current) return;
      setTapRipple((cur) => (cur?.id === id ? null : cur));
    }, 320);
  }

  function down(e: PointerEvent<HTMLElement>) {
    const s = job.current;
    if (!s || !touch || !e.isPrimary || e.button !== 0) return;
    const startPt = point(e, platform);
    if (!startPt) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    s.gesture = { id: e.pointerId, start: startPt, seq: s.seq };
  }

  function up(e: PointerEvent<HTMLElement>) {
    const s = job.current;
    if (!s?.gesture || s.gesture.id !== e.pointerId) return;
    const { start: startPt, seq } = s.gesture;
    s.gesture = undefined;
    const end = point(e, platform);
    if (!end || !touch || (!s.stream && seq !== s.seq)) return;
    if (Math.hypot(startPt[0] - end[0], startPt[1] - end[1]) < 12) {
      triggerRipple(e);
      void command("tap", startPt, seq);
    } else {
      void command("swipe", [...startPt, ...end], seq);
    }
  }

  const currentStage = state?.stage ?? "allocating";
  const progressPct = active ? stageProgress[currentStage] : 0;
  const status = !active
    ? "未启动"
    : !state
      ? stages.allocating
      : state.stage !== "ready"
        ? stages[state.stage]
        : state.pending || busy
          ? "响应中…"
          : !fresh
            ? "同步画面…"
            : state.enabled
              ? "可操作"
              : "只读预览";

  const statusTone = !active
    ? "neutral"
    : state?.stage === "ready" && fresh && state.enabled
      ? "success"
      : "accent";

  const screenNode = (
    <PhoneDeviceFrame model={activePhoneModel} aspectRatio={`${width}/${height}`} expanded={expanded}>
      {/* Live VP8 canvas: never hide during tap transitions once first frame is painted */}
      {streaming && (
        <canvas
          ref={canvas}
          width={settings.codedWidth}
          height={settings.codedHeight}
          hidden={!hasVideoFrame}
          aria-label={name + "设备实时视频"}
          className={
            "h-full w-full select-none object-fill " + (touch ? "touch-none cursor-pointer" : "")
          }
          onPointerDown={down}
          onPointerUp={up}
          onLostPointerCapture={() => {
            if (job.current) job.current.gesture = undefined;
          }}
          onPointerCancel={() => {
            if (job.current) job.current.gesture = undefined;
          }}
        />
      )}

      {/* Persistent PNG <img> without frame-key remount so frames swap with zero black flash */}
      {!streaming && picture && (
        <img
          alt={name + "设备实时画面"}
          draggable={false}
          className={
            "h-full w-full select-none object-fill " + (touch ? "touch-none cursor-pointer" : "")
          }
          width={width}
          height={height}
          src={picture.src}
          onLoad={() => {
            loadedSrcRef.current = picture.src;
            setDisplayed(picture.seq);
          }}
          onError={() => {
            if (job.current) stop(job.current, "画面校验失败，已断开。");
          }}
          onPointerDown={down}
          onPointerUp={up}
          onLostPointerCapture={() => {
            if (job.current) job.current.gesture = undefined;
          }}
          onPointerCancel={() => {
            if (job.current) job.current.gesture = undefined;
          }}
        />
      )}

      {/* Tactile tap feedback ring */}
      {tapRipple && hasVisualFrame && (
        <span
          aria-hidden
          className="pointer-events-none absolute z-20 size-8 -translate-x-1/2 -translate-y-1/2 animate-ping rounded-full bg-accent/35 ring-2 ring-white/70"
          style={{ left: `${tapRipple.xPct}%`, top: `${tapRipple.yPct}%` }}
        />
      )}

      {/* In-screen boot / idle / error overlay when no frame is painted yet */}
      {!hasVisualFrame && (
        <div
          className="flex h-full w-full flex-col items-center justify-center gap-3.5 px-5 text-center text-white"
          style={{
            background: "linear-gradient(180deg, var(--brand-obsidian-top), var(--brand-obsidian-bottom))",
          }}
        >
          <div className="flex size-12 items-center justify-center rounded-2xl bg-white/10 ring-1 ring-white/15">
            {active ? (
              <Spinner />
            ) : (
              <Smartphone size={22} strokeWidth={1.6} className="text-white/80" aria-hidden />
            )}
          </div>
          <div className="space-y-1">
            <p className="text-body font-medium text-white">
              {native ? name : "HarmonyOS 6.0"}
            </p>
            <p className="text-caption text-white/70" role="status">
              {active
                ? `${status}${bootElapsedSec >= 2 ? ` · ${formatElapsed(bootElapsedSec)}` : ""}`
                : embedded && notice
                  ? notice
                  : available && embedded
                    ? "准备就绪"
                    : `${width} × ${height}`}
            </p>
          </div>
          {active && (
            <div className="w-40 space-y-1.5">
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
                <div
                  className="h-full rounded-full bg-accent transition-all duration-500"
                  style={{ width: `${progressPct}%` }}
                />
              </div>
              {!native && currentStage === "boot" && (
                <p className="text-caption text-white/55">预热就绪约 15 秒 · 首次冷启动约 1–2 分钟</p>
              )}
            </div>
          )}
          {embedded && !active && (
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              {available ? (
                <Button type="button" size="sm" onClick={() => void start()}>
                  <Play size={13} aria-hidden />
                  {notice ? "重新连接" : "启动预览"}
                </Button>
              ) : (
                auth &&
                notice && (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => setRetry((n) => n + 1)}
                  >
                    <RefreshCw size={13} aria-hidden />
                    重新检测
                  </Button>
                )
              )}
              {projectDigest && onReturnDemo && !available && (
                <Button type="button" size="sm" variant="secondary" onClick={onReturnDemo}>
                  切换演示包
                </Button>
              )}
            </div>
          )}
        </div>
      )}
    </PhoneDeviceFrame>
  );

  // Embedded right-sidebar preview: minimalist phone-first experience with secondary controls in ⋯ menu.
  if (embedded) {
    const shortDigest = target?.digest ? target.digest.slice(0, 12) : projectDigest?.slice(0, 12);
    return (
      <section
        className="flex min-w-0 flex-col items-center gap-2.5 text-body"
        aria-label={"应用开发" + name + "预览"}
        data-testid={"app-mode-" + platform + "-preview"}
      >
        {screenNode}

        {notice && hasVisualFrame && (
          <p role="alert" className="text-center text-caption text-warning-fg">
            {notice}
          </p>
        )}

        {/* Ultra-minimal single-row dock beneath the phone */}
        <div className="flex w-full max-w-[320px] items-center justify-between gap-2 px-1">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={!touch}
            onClick={() => void command("back")}
            aria-label={platform === "ios" ? "左缘返回" : "返回"}
          >
            <ArrowLeft size={14} strokeWidth={1.75} aria-hidden />
            <span>{platform === "ios" ? "左缘返回" : "返回"}</span>
          </Button>

          <span
            className="inline-flex min-w-0 items-center gap-1.5 truncate text-caption text-muted"
            role="status"
          >
            <StatusDot tone={statusTone} />
            <span className="truncate">
              {status}
              {state?.stage === "ready"
                ? ` · ${Math.max(1, Math.ceil(state.remaining / 60000))}m`
                : ""}
            </span>
          </span>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <IconButton type="button" size="sm" aria-label="更多设备操作" title="更多操作">
                <MoreHorizontal size={15} strokeWidth={1.75} aria-hidden />
              </IconButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              {(target?.app || shortDigest) && (
                <>
                  <DropdownMenuLabel className="font-normal text-caption text-muted">
                    <span className="block truncate font-medium text-fg">
                      {target?.app || (projectDigest ? "当前项目测试包" : "内置演示包")}
                    </span>
                    {shortDigest && <span className="block font-mono">SHA {shortDigest}…</span>}
                  </DropdownMenuLabel>
                  <DropdownMenuSeparator />
                </>
              )}
              {active && (
                <DropdownMenuItem
                  disabled={busy || (!state?.enabled && !fresh) || state?.pending}
                  onSelect={() => {
                    const nextReadOnly = !!state?.enabled;
                    setUserReadOnly(nextReadOnly);
                    void command(nextReadOnly ? "disable" : "enable");
                  }}
                >
                  {state?.enabled ? "切回只读" : "启用操作"}
                </DropdownMenuItem>
              )}
              {!active && (
                <DropdownMenuItem onSelect={() => setRetry((n) => n + 1)}>
                  重新检测设备
                </DropdownMenuItem>
              )}
              {!active && onBuildCurrent && (
                <DropdownMenuItem onSelect={onBuildCurrent}>构建当前项目</DropdownMenuItem>
              )}
              {!active && projectDigest && onReturnDemo && (
                <DropdownMenuItem onSelect={onReturnDemo}>返回演示包</DropdownMenuItem>
              )}
              {log.length > 0 && (
                <DropdownMenuItem onSelect={() => setShowLogs((v) => !v)}>
                  {showLogs ? "隐藏调试日志" : "查看调试日志"}
                </DropdownMenuItem>
              )}
              {active && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onSelect={() => job.current && stop(job.current, "", true)}
                  >
                    结束并释放
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        {showLogs && log.length > 0 && (
          <div className="w-full max-w-[320px] rounded-xl border border-border bg-bg/60 px-3 py-2 text-caption text-muted">
            <ol className="space-y-0.5">
              {log.map((event, index) => (
                <li key={index}>{event}</li>
              ))}
            </ol>
          </div>
        )}
      </section>
    );
  }

  // Standalone AppWorkbench developer mode (preserves explicit manual controls & tests).
  return (
    <section
      className="grid min-w-0 gap-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]"
      aria-label="鸿蒙模拟器"
    >
      <div className="oc-surface-recessed grid min-w-0 place-items-center rounded-2xl p-3">
        {screenNode}
      </div>
      <div className="flex min-w-0 flex-col gap-2.5 py-0.5">
        <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
          <strong className="text-meta">从简 · 鸿蒙模拟器</strong>
          {video && (
            <span className="text-caption text-muted">
              实时视频 · VP8 · {settings.codedWidth}×{settings.codedHeight}
            </span>
          )}
        </div>
        <p className="text-meta text-muted" role="status">
          {status}
          {state?.stage === "ready" && " · 剩余 " + Math.ceil(state.remaining / 60000) + " 分钟"}
        </p>
        {notice && (
          <p role="alert" className="text-meta text-warning-fg">
            {notice}
          </p>
        )}
        {identified && available && (
          <p className="break-all text-caption text-muted">
            {target?.app} · SHA-256 <code>{target?.digest}</code>
          </p>
        )}
        {!active ? (
          <>
            {projectDigest && available && (
              <p className="text-meta text-muted">
                {platform === "harmony" ? "模拟器专用未签名 HAP" : "已验签 APK"}
                ，仅安装到本次空白模拟器。请核对包名和摘要，操作权限需另行启用。
              </p>
            )}
            {!native && (
              <p className="text-meta text-muted">
                冷启动通常需要 3–6 分钟。实例独占，结束后删除测试数据。
              </p>
            )}
            {auth && notice && (
              <Button type="button" variant="secondary" onClick={() => setRetry((n) => n + 1)}>
                重新检测
              </Button>
            )}
            <Button type="button" disabled={!auth || !available} onClick={() => void start()}>
              {projectDigest && available ? "确认安装并启动" : "启动模拟器"}
            </Button>
          </>
        ) : (
          <>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                disabled={busy || (!state?.enabled && !fresh) || state?.pending}
                onClick={() => void command(state?.enabled ? "disable" : "enable")}
              >
                {state?.enabled ? "切回只读" : "启用操作"}
              </Button>
              <Button
                type="button"
                variant="secondary"
                disabled={!touch}
                onClick={() => void command("back")}
              >
                {platform === "ios" ? "左缘返回" : "返回"}
              </Button>
            </div>
            <p className="text-meta">
              {state?.enabled
                ? "在画面上点击或拖动滑动。每次操作后请等待新画面。"
                : "确认前台画面后可启用点击、滑动和返回。"}
            </p>
            <Button
              type="button"
              variant="secondary"
              onClick={() => job.current && stop(job.current, "已断开并请求释放设备。", true)}
            >
              结束并释放
            </Button>
          </>
        )}
        <p className="text-caption text-muted">
          仅供离线测试，请勿登录或输入隐私数据。离开应用即停控；窗口失焦时释放设备；关闭工具、断连或节点保护触发时释放。单次最长{" "}
          {native ? 10 : 15} 分钟。
        </p>
      </div>
    </section>
  );
}

export function HarmonySimulator() {
  return <DeviceSimulator />;
}
