import type { KeyboardEvent, PointerEvent, RefObject, WheelEvent } from "react";
import { Button } from "../ui";
import { PhoneDeviceFrame, type PhoneModelId } from "./PhoneDeviceFrame";
import { SimulatorScreenOverlay } from "./SimulatorControls";
import type { Platform } from "./harmonyVideo";
import type { Capability, SimulatorDiagnostics, Snapshot, TapRipple } from "./simulatorHelpers";

type ScreenProps = {
  platform: Platform;
  name: string;
  width: number;
  height: number;
  codedWidth: number;
  codedHeight: number;
  phoneModel: PhoneModelId;
  expanded: boolean;
  embedded: boolean;
  streaming: boolean;
  hasVideoFrame: boolean;
  hasVisualFrame: boolean;
  touch: boolean;
  active: boolean;
  available: boolean;
  hasAuth: boolean;
  status: string;
  notice: string;
  currentStage: string;
  progressPct: number;
  bootElapsedSec: number;
  projectDigest?: string;
  picture?: { seq: number; src: string };
  tapRipple: TapRipple | null;
  canvasRef: RefObject<HTMLCanvasElement | null>;
  diagnostics: SimulatorDiagnostics | null;
  hasLastScreenshot: boolean;
  sendingFix: boolean;
  onImageLoad: (seq: number, src: string) => void;
  onImageError: () => void;
  onPointerDown: (e: PointerEvent<HTMLElement>) => void;
  onPointerMove: (e: PointerEvent<HTMLElement>) => void;
  onPointerUp: (e: PointerEvent<HTMLElement>) => void;
  onWheel: (e: WheelEvent<HTMLElement>) => void;
  onKeyDown: (e: KeyboardEvent<HTMLElement>) => void;
  onCancelGesture: () => void;
  onStart: () => void;
  onRetry: () => void;
  onReturnDemo?: () => void;
  onSendToAiFix?: () => void;
};

export function SimulatorScreen({
  platform,
  name,
  width,
  height,
  codedWidth,
  codedHeight,
  phoneModel,
  expanded,
  embedded,
  streaming,
  hasVideoFrame,
  hasVisualFrame,
  touch,
  active,
  available,
  hasAuth,
  status,
  notice,
  currentStage,
  progressPct,
  bootElapsedSec,
  projectDigest,
  picture,
  tapRipple,
  canvasRef,
  diagnostics,
  hasLastScreenshot,
  sendingFix,
  onImageLoad,
  onImageError,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onWheel,
  onKeyDown,
  onCancelGesture,
  onStart,
  onRetry,
  onReturnDemo,
  onSendToAiFix,
}: ScreenProps) {
  const interactiveClass =
    "h-full w-full select-none object-fill outline-none " +
    (touch ? "touch-none cursor-pointer" : "");

  return (
    <PhoneDeviceFrame model={phoneModel} aspectRatio={`${width}/${height}`} expanded={expanded}>
      {streaming && (
        <canvas
          ref={canvasRef}
          width={codedWidth}
          height={codedHeight}
          hidden={!hasVideoFrame}
          tabIndex={touch ? 0 : undefined}
          aria-label={name + "设备实时视频"}
          className={interactiveClass}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onWheel={onWheel}
          onKeyDown={onKeyDown}
          onLostPointerCapture={onCancelGesture}
          onPointerCancel={onCancelGesture}
        />
      )}

      {!streaming && picture && (
        <img
          alt={name + "设备实时画面"}
          draggable={false}
          tabIndex={touch ? 0 : undefined}
          className={interactiveClass}
          width={width}
          height={height}
          src={picture.src}
          onLoad={() => onImageLoad(picture.seq, picture.src)}
          onError={onImageError}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onWheel={onWheel}
          onKeyDown={onKeyDown}
          onLostPointerCapture={onCancelGesture}
          onPointerCancel={onCancelGesture}
        />
      )}

      {tapRipple && hasVisualFrame && (
        <span
          aria-hidden
          className={
            "pointer-events-none absolute z-20 -translate-x-1/2 -translate-y-1/2 animate-ping rounded-full ring-2 ring-white/75 " +
            (tapRipple.longPress ? "size-11 bg-warning/40" : "size-8 bg-accent/35")
          }
          style={{ left: `${tapRipple.xPct}%`, top: `${tapRipple.yPct}%` }}
        />
      )}

      {!hasVisualFrame && (
        <SimulatorScreenOverlay
          platform={platform}
          name={name}
          width={width}
          height={height}
          embedded={embedded}
          active={active}
          available={available}
          hasAuth={hasAuth}
          status={status}
          notice={notice}
          currentStage={currentStage}
          progressPct={progressPct}
          bootElapsedSec={bootElapsedSec}
          projectDigest={projectDigest}
          canSendToAiFix={Boolean(
            onSendToAiFix && (notice || diagnostics || hasLastScreenshot),
          )}
          sendingFix={sendingFix}
          onStart={onStart}
          onRetry={onRetry}
          onReturnDemo={onReturnDemo}
          onSendToAiFix={onSendToAiFix}
        />
      )}
    </PhoneDeviceFrame>
  );
}

type StandalonePanelProps = {
  platform: Platform;
  native: boolean;
  identified: boolean;
  video: boolean;
  codedWidth: number;
  codedHeight: number;
  status: string;
  notice: string;
  state?: Snapshot;
  target?: Capability;
  projectDigest?: string;
  available: boolean;
  active: boolean;
  hasAuth: boolean;
  busy: boolean;
  fresh: boolean;
  touch: boolean;
  onRetry: () => void;
  onStart: () => void;
  onToggleEnable: () => void;
  onBack: () => void;
  onStop: () => void;
};

export function SimulatorStandalonePanel({
  platform,
  native,
  identified,
  video,
  codedWidth,
  codedHeight,
  status,
  notice,
  state,
  target,
  projectDigest,
  available,
  active,
  hasAuth,
  busy,
  fresh,
  touch,
  onRetry,
  onStart,
  onToggleEnable,
  onBack,
  onStop,
}: StandalonePanelProps) {
  return (
    <div className="flex min-w-0 flex-col gap-2.5 py-0.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
        <strong className="text-meta">从简 · 鸿蒙模拟器</strong>
        {video && (
          <span className="text-caption text-muted">
            实时视频 · VP8 · {codedWidth}×{codedHeight}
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
          {hasAuth && notice && (
            <Button type="button" variant="secondary" onClick={onRetry}>
              重新检测
            </Button>
          )}
          <Button type="button" disabled={!hasAuth || !available} onClick={onStart}>
            {projectDigest && available ? "确认安装并启动" : "启动模拟器"}
          </Button>
        </>
      ) : (
        <>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              disabled={busy || (!state?.enabled && !fresh) || state?.pending}
              onClick={onToggleEnable}
            >
              {state?.enabled ? "切回只读" : "启用操作"}
            </Button>
            <Button type="button" variant="secondary" disabled={!touch} onClick={onBack}>
              {platform === "ios" ? "左缘返回" : "返回"}
            </Button>
          </div>
          <p className="text-meta">
            {state?.enabled
              ? "在画面上点击或拖动滑动。每次操作后请等待新画面。"
              : "确认前台画面后可启用点击、滑动和返回。"}
          </p>
          <Button type="button" variant="secondary" onClick={onStop}>
            结束并释放
          </Button>
        </>
      )}
      <p className="text-caption text-muted">
        仅供离线测试，请勿登录或输入隐私数据。离开应用即停控；窗口失焦时释放设备；关闭工具、断连或节点保护触发时释放。单次最长{" "}
        {native ? 10 : 15} 分钟。
      </p>
    </div>
  );
}
