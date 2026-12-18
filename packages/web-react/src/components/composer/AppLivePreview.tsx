import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../ui";

type Picker = Window & { showDirectoryPicker?: (options: { mode: "read" }) => Promise<FileSystemDirectoryHandle> };
type Source = "window" | "file";
const maxAge = 6000;
const command = 'python3 -B "$K" preview --root "$PROJECT" --target android --device "$ID" --isolated --duration 300 --out "$FRESH"';

function isFrame(data: ArrayBuffer) {
  if (data.byteLength < 33) return false;
  const view = new DataView(data);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  return view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a &&
    view.getUint32(8) === 13 && view.getUint32(12) === 0x49484452 &&
    width > 0 && height > 0 && width * height <= 24_000_000;
}

// One read at a time. An atomic replace can invalidate a File during arrayBuffer().
// The independent expiry also clears the last frame if getFile() itself hangs.
function watchFrames(folder: FileSystemDirectoryHandle, signal: AbortSignal,
  show: (url: string) => void, stop: (reason: string) => void) {
  let url = "";
  let modified = 0;
  let poll: number;
  const lost = () => stop("画面已过期。请确认采集仍在运行，再重新选择文件。");
  let expiry = window.setTimeout(lost, maxAge);
  signal.addEventListener("abort", () => {
    window.clearTimeout(expiry);
    window.clearTimeout(poll);
    if (url) URL.revokeObjectURL(url);
  }, { once: true });
  async function read() {
    try {
      const handle = await folder.getFileHandle("latest.png");
      if (signal.aborted) return;
      const file = await handle.getFile();
      if (signal.aborted) return;
      if (file.name !== "latest.png" || file.size > 16 * 1024 ** 2) return stop("请选择采集工具生成的 latest.png（不超过 16 MB）。");
      if (file.lastModified !== modified) {
        const data = await file.arrayBuffer();
        if (signal.aborted) return;
        const age = Date.now() - file.lastModified;
        if (age < 0 || age >= maxAge) return lost();
        if (!isFrame(data)) return stop("画面不是有效的 PNG，或分辨率过高。");
        const next = URL.createObjectURL(new Blob([data], { type: "image/png" }));
        if (url) URL.revokeObjectURL(url);
        url = next;
        modified = file.lastModified;
        window.clearTimeout(expiry);
        expiry = window.setTimeout(lost, maxAge - age);
        show(url);
      }
    } catch (err) {
      if (signal.aborted) return;
      if (!(err instanceof DOMException && err.name === "NotReadableError")) {
        return stop("采集已停止或文件无法读取。");
      }
    }
    if (!signal.aborted) poll = window.setTimeout(read, 500);
  }
  void read();
}

export function AppLivePreview() {
  const current = useRef<AbortController | null>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [source, setSource] = useState<Source | null>(null);
  const [frame, setFrame] = useState("");
  const [message, setMessage] = useState("只在本机显示，不录音、不上传，也不会操作设备。");
  const canShare = !!navigator.mediaDevices?.getDisplayMedia;
  const canOpen = !!(window as Picker).showDirectoryPicker;
  const stop = useCallback((reason: string) => {
    current.current?.abort();
    current.current = null;
    setSource(null);
    setFrame("");
    setMessage(reason);
  }, []);

  useEffect(() => {
    const close = () => stop("预览已停止。");
    window.addEventListener("pagehide", close);
    return () => {
      current.current?.abort();
      window.removeEventListener("pagehide", close);
    };
  }, [stop]);

  async function start(choice: Source) {
    if (current.current) return;
    const controller = new AbortController();
    current.current = controller;
    const { signal } = controller;
    const end = (reason: string) => { if (!signal.aborted) stop(reason); };
    const timer = window.setTimeout(() => end("已到 15 分钟预览上限。"), 900_000);
    signal.addEventListener("abort", () => window.clearTimeout(timer), { once: true });
    setSource(choice);
    setMessage("等待本机授权…");
    try {
      if (choice === "file") {
        const folder = await (window as Picker).showDirectoryPicker!({ mode: "read" });
        if (signal.aborted) return;
        setMessage("等待设备画面…");
        watchFrames(folder, signal, (url) => {
          setFrame(url);
          setMessage("本机采集中 · 每秒最多 2 帧");
        }, end);
        return;
      }
      // Browser picker hints are advisory. Verify the actual surface before attaching it.
      const options = { video: { displaySurface: "window" }, audio: false,
        monitorTypeSurfaces: "exclude", surfaceSwitching: "exclude" } as const;
      const stream = await navigator.mediaDevices.getDisplayMedia(options);
      const release = () => { for (const track of stream.getTracks()) track.stop(); };
      const player = video.current;
      if (signal.aborted || !player) return release();
      signal.addEventListener("abort", () => {
        player.srcObject = null;
        release();
      }, { once: true });
      const [track] = stream.getVideoTracks();
      if (stream.getTracks().length !== 1 || track?.getSettings().displaySurface !== "window") {
        return end("只能预览单个窗口。整屏、标签页和无法识别的来源均已断开。");
      }
      if (track.readyState !== "live") return end("窗口共享已结束。");
      track.addEventListener("ended", () => end("窗口共享已结束。"), { signal });
      track.addEventListener("mute", () => end("窗口画面已中断。"), { signal });
      player.addEventListener("error", () => end("无法播放此窗口。"), { signal });
      player.srcObject = stream;
      await player.play();
      if (!signal.aborted) setMessage("窗口实时预览 · 无声");
    } catch {
      end("已取消或无法预览。请检查浏览器权限及来源。");
    }
  }

  return (
    <section className="grid min-w-0 gap-3 text-body" aria-label="本机实时预览">
      <div className="oc-surface-recessed grid min-w-0 gap-3 rounded-xl p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p role="status" className="text-meta text-muted">{message}</p>
          {source && <Button type="button" variant="secondary" onClick={() => stop("预览已停止。")}>停止预览</Button>}
        </div>
        <video ref={video} muted playsInline disablePictureInPicture aria-label="镜像窗口"
          hidden={source !== "window"} className="max-h-[48dvh] w-full rounded-lg object-contain" />
        {frame && <img key={frame} src={frame} alt="设备当前画面" className="max-h-[48dvh] w-full rounded-lg object-contain"
          onError={(e) => { if (e.currentTarget.src === frame) stop("无法显示设备画面。"); }} />}
      </div>
      {!source && <>
        <div className="oc-surface-card grid gap-2 p-3">
          <strong>模拟器或手机镜像</strong>
          <p className="text-meta text-muted">请先隐藏通知和敏感信息，再选择单个应用窗口。切换工作台页签或关闭后自动断开，最长 15 分钟。</p>
          {canShare ? <Button type="button" className="justify-self-start" onClick={() => void start("window")}>选择镜像窗口</Button>
            : <p className="text-meta text-muted">当前环境不支持窗口共享，请使用桌面浏览器的安全连接。</p>}
        </div>
        <div className="oc-surface-card grid min-w-0 gap-2 p-3">
          <strong>设备连续截图</strong>
          <p className="text-meta text-muted">在已授权的本机启动 appkit 采集，选择专用输出目录。只读取 latest.png，停止预览不会关闭终端采集。</p>
          <details className="min-w-0 text-meta">
            <summary className="cursor-pointer font-medium">如何启动采集？</summary>
            <p className="my-2 text-muted">设置工具目录 K、工程目录 PROJECT、独占设备 ID 和新目录 FRESH。目标可改为 harmony 或 ios（仅 Mac 模拟器）。按 Ctrl+C 停止。</p>
            <code className="block break-all rounded-lg bg-surface p-2 font-mono text-caption">{command}</code>
          </details>
          {canOpen ? <Button type="button" variant="secondary" className="justify-self-start" onClick={() => void start("file")}>选择采集目录</Button>
            : <p className="text-meta text-muted">持续读取本机文件需要桌面版 Chrome 或 Edge 的安全连接。</p>}
        </div>
      </>}
    </section>
  );
}
