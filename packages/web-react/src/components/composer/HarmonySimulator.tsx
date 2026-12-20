import { playVideo, supportsVideo, type FrameStatus } from "./harmonyVideo";
import { useEffect, useRef, useState, type PointerEvent } from "react";
import { useAuthAccessGeneration } from "../../hooks/useAuthAccessGeneration";
import { useOptionalAuth } from "../../hooks/useProjectScope";
import { fetchAuthenticatedJson } from "../../lib/api/http";
import { Button } from "../ui";

const stages = {
  allocating: "正在分配独占实例", image: "正在校验鸿蒙镜像", boot: "正在启动系统",
  install: "正在安装从简", launch: "正在打开应用", ready: "设备已启动",
};
type Snapshot = FrameStatus & { png?: string };
type Point = [number, number];
type Session = {
  id: string; epoch: number; seq: number; timer?: number; sent: boolean;
  stream?: AbortController; drawn?: number;
  awaitingGesture?: boolean; revision: number; gesture?: { id: number; seq: number; start: Point };
};
type HarmonySimulatorProps = {
  /** Render inside the application-mode right rail instead of the manual tool modal. */
  embedded?: boolean;
  /** Let the application-mode rail request a device as soon as the node is available. */
  autoStart?: boolean;
};
function point(e: PointerEvent<HTMLElement>): Point | undefined {
  const b = e.currentTarget.getBoundingClientRect();
  const x = Math.floor((e.clientX - b.left) * 720 / b.width);
  const y = Math.floor((e.clientY - b.top) * 1560 / b.height);
  if (x >= 0 && x < 720 && y >= 0 && y < 1560) return [x, y];
}
function message(error: unknown) {
  switch ((error as { code?: string })?.code) {
    case "LAB_BUSY": return "设备正在使用或释放中，请稍后再试。";
    case "LAB_ENDED": return "设备已释放。节点保护、断开连接或超时都会结束会话。";
    case "LAB_FORBIDDEN": return "仅已授权的个人版机主可用。";
    case "LAB_UNAVAILABLE": return "尚未配置鸿蒙模拟器节点。";
    default: return "无法连接模拟器，已停止本窗口的操作。";
  }
}

export function HarmonySimulator({ embedded = false, autoStart = false }: HarmonySimulatorProps = {}) {
  const auth = useOptionalAuth();
  const generation = useAuthAccessGeneration(auth);
  const job = useRef<Session | null>(null);
  const autoStartAttempted = useRef(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [video, setVideo] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [available, setAvailable] = useState(false);
  const [active, setActive] = useState(false);
  const [state, setState] = useState<Snapshot>();
  const [picture, setPicture] = useState<{ seq: number; src: string }>();
  const [displayed, setDisplayed] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [stale, setStale] = useState(false);
  const fresh = !stale && state?.fresh && (streaming || (!!picture && displayed === state.seq));
  const touch = !!(fresh && state?.enabled && !busy && !state.pending);

  useEffect(() => {
    let current = true;
    autoStartAttempted.current = false;
    setAvailable(false); setVideo(false);
    if (!auth) { setNotice("请先登录已授权的个人版账号。"); return; }
    void fetchAuthenticatedJson<{ available: boolean; video?: boolean }>(auth, "/api/app-lab/harmony", {
      method: "POST", cache: "no-store", signal: AbortSignal.timeout(8000),
      body: JSON.stringify({ op: "availability" }),
    }).then(async data => {
      const canPlay = !!data.video && await supportsVideo();
      if (!current) return;
      setVideo(canPlay); setAvailable(data.available === true);
      setNotice(data.available === true ? "" : "尚未配置鸿蒙模拟器节点。");
    }).catch(e => { if (current) setNotice(message(e)); });
    return () => { current = false; };
  }, [auth, generation]);

  function send<T>(s: Session, op: string, extra = {}) {
    if (!auth || s.epoch !== auth.snapshot().epoch) return Promise.reject(new Error("expired"));
    return fetchAuthenticatedJson<T>(auth, "/api/app-lab/harmony", {
      method: "POST", cache: "no-store", body: JSON.stringify({ id: s.id, op, ...extra }),
      signal: AbortSignal.timeout(9000), keepalive: op === "stop",
    });
  }
  function stop(s: Session, reason = "") {
    if (job.current !== s) return;
    job.current = null;
    s.stream?.abort(); setStreaming(false);
    window.clearTimeout(s.timer);
    void send(s, "stop").catch(() => undefined);
    setPicture(undefined); setDisplayed(0); setState(undefined); setActive(false);
    setConfirmed(false); setBusy(false); setStale(false); setNotice(reason);
  }
  useEffect(() => {
    const s = job.current;
    if (s && s.epoch !== auth?.snapshot().epoch) stop(s, "登录状态已变更，请重新启动。");
  }, [generation, auth]);
  useEffect(() => {
    const close = () => { if (job.current) stop(job.current); };
    const blur = () => {
      if (job.current?.stream) stop(job.current, "已离开视频窗口，设备已请求释放。");
    };
    const hidden = () => { if (document.visibilityState === "hidden") blur(); };
    window.addEventListener("pagehide", close);
    window.addEventListener("blur", blur);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("pagehide", close);
      window.removeEventListener("blur", blur);
      document.removeEventListener("visibilitychange", hidden);
      close();
    };
  }, [auth]);
  useEffect(() => {
    if (!picture) return;
    const timer = window.setTimeout(() => setStale(true), 7000);
    return () => window.clearTimeout(timer);
  }, [picture]);

  function decoded(s: Session, next: FrameStatus) {
    if (job.current !== s) return;
    if (next.fresh) {
      s.seq = next.seq; s.drawn = performance.now();
      setStale(false);
      if (!s.sent && s.awaitingGesture && !next.pending) {
        s.awaitingGesture = false;
        if (!next.enabled) setNotice("画面或操作范围已变，手势未执行。请确认新画面后重新启用操作。");
      }
    }
    if (!s.sent) setState(old => old && old.stage === next.stage && old.pending === next.pending &&
      old.enabled === next.enabled && old.fresh === next.fresh &&
      Math.ceil(old.remaining / 60000) === Math.ceil(next.remaining / 60000) ? old : next);
  }
  async function stream(s: Session) {
    if (!s.stream || !auth) return;
    // Periodic authenticated lease renewal; frames arrive exclusively on watch.
    const renew = async () => {
      if (job.current !== s) return;
      try {
        await send(s, "renew", { seq: s.seq });
        if (job.current === s) s.timer = window.setTimeout(renew, 12000);
      } catch (e) { stop(s, message(e)); }
    };
    s.timer = window.setTimeout(renew, 12000);
    try { await playVideo(auth, s.id, s.stream, () => canvas.current, status => decoded(s, status)); }
    catch { stop(s, "视频已断开或应用已离开前台，设备已请求释放。"); }
  }
  async function refresh(s: Session) {
    if (job.current !== s) return;
    try {
      if (document.visibilityState !== "hidden" && !s.sent) {
        const revision = s.revision;
        const next = await send<Snapshot>(s, "poll", { seq: s.seq });
        if (job.current !== s) return;
        if (s.revision === revision && !s.sent && !s.gesture) {
          if (s.awaitingGesture && !next.pending && next.fresh) {
            s.awaitingGesture = false;
            if (!next.enabled) setNotice("画面或操作范围已变，手势未执行。请确认新画面后重新启用操作。");
          }
          setState(next);
          if (!next.fresh) { setPicture(undefined); setDisplayed(0); }
          else if (next.png && next.seq > s.seq) {
            s.seq = next.seq;
            setPicture({ seq: next.seq, src: "data:image/png;base64," + next.png });
            setStale(false);
          }
        }
      }
      s.timer = window.setTimeout(() => void refresh(s), s.seq ? 550 : 1450);
    } catch (e) { stop(s, message(e)); }
  }
  async function start(force = false) {
    if (!auth || !available || job.current || (!confirmed && !force) || document.visibilityState === "hidden") return;
    const id = Array.from(crypto.getRandomValues(new Uint8Array(24)), n => n.toString(16).padStart(2, "0")).join("");
    const s: Session = { id, epoch: auth.snapshot().epoch, seq: 0, revision: 0, sent: false };
    job.current = s; setNotice(""); setActive(true);
    try {
      if (video) { s.stream = new AbortController(); setStreaming(true); }
      await send(s, video ? "video" : "start");
      if (job.current !== s) { void send(s, "stop").catch(() => undefined); return; }
      if (s.stream) { void stream(s); } else await refresh(s);
    } catch (e) { stop(s, message(e)); }
  }
  useEffect(() => {
    if (!autoStart || !available || job.current || autoStartAttempted.current) return;
    autoStartAttempted.current = true;
    setConfirmed(true);
    void start(true);
  }, [autoStart, available]);

  async function command(op: "enable" | "disable" | "tap" | "swipe" | "back", points: number[] = [], seq?: number) {
    const s = job.current;
    if (!s || s.sent || document.visibilityState === "hidden" ||
        (op !== "disable" && (op === "enable" ? !fresh : !touch))) return;
    if (s.stream && op !== "disable" && (!s.drawn || performance.now() - s.drawn > 2100)) return;
    s.revision++; s.sent = true; s.gesture = undefined; setBusy(true); setNotice("");
    const toggle = op === "enable" || op === "disable";
    try {
      await send(s, op, op === "disable" ? {} : toggle ? { seq: s.seq } : { seq: seq ?? s.seq, points });
      if (job.current === s) s.awaitingGesture = !toggle;
      if (job.current === s) setState(v => v && (toggle
        ? { ...v, enabled: op === "enable" } : { ...v, pending: true }));
    } catch (e) {
      const code = (e as { code?: string })?.code;
      if (job.current === s && (code === "FRAME_CHANGED" || code === "LAB_LOCKED")) {
        setNotice("画面已更新，请确认后重试。"); setStale(true);
      } else stop(s, message(e));
    } finally {
      if (job.current === s) { s.sent = false; setBusy(false); }
    }
  }
  function down(e: PointerEvent<HTMLElement>) {
    const s = job.current;
    if (!s || !touch || !e.isPrimary || e.button !== 0) return;
    const start = point(e);
    if (!start) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    s.gesture = { id: e.pointerId, start, seq: s.seq };
  }
  function up(e: PointerEvent<HTMLElement>) {
    const s = job.current;
    if (!s?.gesture || s.gesture.id !== e.pointerId) return;
    const { start, seq } = s.gesture;
    s.gesture = undefined;
    const end = point(e);
    // Keep the original down-frame id. Only the node can prove equality across frames.
    if (!end || !touch || (!s.stream && seq !== s.seq)) return;
    if (Math.hypot(start[0] - end[0], start[1] - end[1]) < 12) void command("tap", start, seq);
    else void command("swipe", [...start, ...end], seq);
  }
  const status = !active ? "未启动" : !state ? stages.allocating :
    state.stage !== "ready" ? stages[state.stage] : state.pending || busy ? "等待设备响应" :
      !fresh ? "等待实时画面" : state.enabled ? "可操作" : "只读预览";
  const railNotice = !active
    ? "Agent 会在需要验证前台画面时拉起独占模拟器。"
    : state?.enabled
      ? "已授权交互，可直接在设备画面上操作。"
      : "实时画面已连接，默认只读以避免误触。";
  return (
    <section
      className={"grid min-w-0 gap-4 " + (embedded ? "text-body" : "sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]")}
      aria-label={embedded ? "应用开发鸿蒙预览" : "鸿蒙模拟器"}
      data-testid={embedded ? "app-mode-harmony-preview" : undefined}
    >
      <div className="oc-surface-recessed grid min-w-0 place-items-center rounded-2xl p-3">
        {streaming && <canvas ref={canvas} width={540} height={1170} hidden={!fresh} aria-label="鸿蒙设备实时视频"
          className={"max-h-[54dvh] max-w-full select-none rounded-xl " + (touch ? "touch-none cursor-pointer" : "")}
          style={{ width: "auto", height: "auto", aspectRatio: "6/13" }}
          onPointerDown={down} onPointerUp={up}
           onLostPointerCapture={() => { if (job.current) job.current.gesture = undefined; }}
           onPointerCancel={() => { if (job.current) job.current.gesture = undefined; }} />}
        {!streaming && picture && !stale ? <img key={picture.seq} alt="鸿蒙设备实时画面" draggable={false}
          className={"max-h-[54dvh] max-w-full select-none rounded-xl " + (touch ? "touch-none cursor-pointer" : "")}
          width={720} height={1560} style={{ width: "auto", height: "auto" }}
          src={picture.src} onLoad={() => setDisplayed(picture.seq)}
          onError={() => { if (job.current) stop(job.current, "画面校验失败，已断开。"); }}
          onPointerDown={down} onPointerUp={up}
          onLostPointerCapture={() => { if (job.current) job.current.gesture = undefined; }}
          onPointerCancel={() => { if (job.current) job.current.gesture = undefined; }} /> : streaming && fresh ? null :
          <div className="grid min-h-48 place-content-center gap-2 text-center">
            <strong>HarmonyOS 6.0</strong>
            <span className="text-meta text-muted">{active ? status : "手机 · 720 × 1560"}</span>
          </div>}
      </div>
      <div className="flex min-w-0 flex-col gap-3 py-1">
        <strong>{embedded ? "鸿蒙设备预览" : "从简 · 鸿蒙模拟器"}</strong>{video && <span className="text-meta text-muted">实时视频 · VP8 · 540×1170</span>}
        <p className="text-meta text-muted" role="status">{status}
          {state?.stage === "ready" && " · 剩余 " + Math.ceil(state.remaining / 60000) + " 分钟"}</p>
        {embedded && <p className="text-meta text-muted">{railNotice}</p>}
        {notice && <p role="alert" className="text-meta text-warning-fg">{notice}</p>}
        {!active ? <>
          <p>冷启动通常需要 3–6 分钟。实例独占，结束后删除测试数据。</p>
          <label className="flex items-start gap-2 text-meta">
            <input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
            允许在空白模拟器安装指定的从简测试包并查看画面
          </label>
          <Button type="button" disabled={!auth || !available || !confirmed} onClick={() => void start()}>启动模拟器</Button>
        </> : <>
          <div className="flex flex-wrap gap-2">
            <Button type="button" disabled={busy || (!state?.enabled && !fresh) || state?.pending}
              onClick={() => void command(state?.enabled ? "disable" : "enable")}>
              {state?.enabled ? "切回只读" : "启用操作"}</Button>
            <Button type="button" variant="secondary" disabled={!touch} onClick={() => void command("back")}>返回</Button>
          </div>
          <p className="text-meta">{state?.enabled ? "在画面上点击或拖动滑动。每次操作后请等待新画面。" : "确认前台画面后可启用点击、滑动和返回。"}</p>
          <Button type="button" variant="secondary" onClick={() => job.current && stop(job.current, "已断开并请求释放设备。")}>结束并释放</Button>
        </>}
        <p className="text-meta text-muted">仅供离线测试，请勿登录或输入隐私数据。离开应用即停控；视频窗口失焦时释放设备；关闭工具、断连或节点保护触发时释放。单次最长 15 分钟。</p>
      </div>
    </section>
  );
}
