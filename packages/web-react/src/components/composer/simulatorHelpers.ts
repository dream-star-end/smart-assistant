import { userFacingError } from "../../lib/userErrorView";
import type { PointerEvent } from "react";
import { fetchAuthenticatedJson } from "../../lib/api/http";
import type { AuthSession } from "../../lib/types";
import { type FrameStatus, type Platform, profile, supportsVideo } from "./harmonyVideo";

export const SIMULATOR_STAGES = {
  allocating: "正在准备设备",
  image: "正在校验安装包",
  boot: "正在启动系统",
  install: "正在安装应用",
  launch: "正在打开应用",
  ready: "已就绪",
} as const;

export const SIMULATOR_STAGE_PROGRESS: Record<keyof typeof SIMULATOR_STAGES, number> = {
  allocating: 14,
  image: 28,
  boot: 52,
  install: 76,
  launch: 90,
  ready: 100,
};

export const RECONNECT_BACKOFFS_MS = [1000, 2000, 3500] as const;
export const LONG_PRESS_DELAY_MS = 450;
export const WHEEL_THROTTLE_MS = 220;

export type DeviceKey = "home" | "enter" | "backspace" | "relaunch";
export type Snapshot = FrameStatus & { png?: string };
export type Point = [number, number];
export type TapRipple = { id: number; xPct: number; yPct: number; longPress?: boolean };

export type SimulatorSession = {
  id: string;
  epoch: number;
  seq: number;
  timer?: number;
  reconnectTimer?: number;
  longPressTimer?: number;
  sent: boolean;
  stream?: AbortController;
  drawn?: number;
  awaitingGesture?: boolean;
  revision: number;
  pollErrors: number;
  streamErrors: number;
  startedAt: number;
  renewNow?: () => void;
  gesture?: {
    id: number;
    seq: number;
    start: Point;
    xPct: number;
    yPct: number;
    longPressed: boolean;
  };
};

export type Capability = {
  available: boolean;
  video?: boolean;
  platform?: string;
  setup?: string;
  reason?: string;
  app?: string;
  digest?: string;
};

export type SimulatorDiagnostics = {
  stage?: string;
  active?: boolean;
  stopReason?: string;
  logs: string[];
  lastError?: string;
};

export type SendToAiFixPayload = {
  text: string;
  screenshotFile?: File;
};

export const FATAL_LAB_CODES = new Set([
  "LAB_BUSY",
  "LAB_ENDED",
  "LAB_FORBIDDEN",
  "LAB_ARTIFACT_CHANGED",
  "LAB_UNAVAILABLE",
  "LAB_RESOURCE_PRESSURE",
  "INVALID_LAB_REQUEST",
  "INVALID_DEVICE_REQUEST",
  "UNAUTHORIZED",
]);

export function isTransientPollError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: string; status?: number; message?: string };
  if (err.message === "expired") return false;
  if (err.code && FATAL_LAB_CODES.has(err.code)) return false;
  if (typeof err.status === "number" && err.status >= 400 && err.status < 500) return false;
  return true;
}

export function formatElapsed(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function formatSimulatorError(error: unknown): string {
  switch ((error as { code?: string })?.code) {
    case "LAB_BUSY":
      return "模拟器正在使用或切换中，请稍后再试。";
    case "LAB_ENDED":
      return "预览会话已结束（超时或应用退出），可点击重新连接。";
    case "LAB_FORBIDDEN":
      return "仅已授权的个人版账号可用。";
    case "LAB_ARTIFACT_CHANGED":
      return "应用构建已更新，请重新检测后启动。";
    case "LAB_RESOURCE_PRESSURE":
      return "模拟器节点资源不足，已暂停预览，请稍后重新检测。";
    case "LAB_UNAVAILABLE":
      return "模拟器暂未就绪，请稍后重新检测。";
    default:
      return "连接已中断，可点击重新连接。";
  }
}

export function formatDiagnosticsReason(
  diag: SimulatorDiagnostics | null | undefined,
  fallback: string,
): string {
  const lastErr = userFacingError(diag?.lastError, "");
  if (lastErr) return lastErr;
  const reason = diag?.stopReason?.trim();
  if (!reason) return fallback;
  const lower = reason.toLowerCase();
  if (lower.includes("crash") || lower.includes("exit")) return "应用异常退出，可发给 AI 排查。";
  if (lower.includes("timeout") || lower.includes("idle")) return "空闲超时，设备已自动释放。";
  if (lower.includes("replace")) return "已切换到新版本实例。";
  if (lower.includes("disconnect")) return "连接已断开，可点击重新连接。";
  return userFacingError(reason, fallback);
}

export function normalizeDiagnostics(data: unknown): SimulatorDiagnostics | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  return {
    stage: typeof d.stage === "string" ? d.stage : undefined,
    active: typeof d.active === "boolean" ? d.active : undefined,
    stopReason: typeof d.stopReason === "string" ? d.stopReason : undefined,
    logs: Array.isArray(d.logs) ? d.logs.filter((x): x is string => typeof x === "string") : [],
    lastError: typeof d.lastError === "string" ? d.lastError : undefined,
  };
}

export async function probeSimulatorAvailability(params: {
  auth: AuthSession;
  platform: Platform;
  path: string;
  name: string;
  identified: boolean;
  embedded: boolean;
  projectDigest?: string;
}): Promise<{ ok: boolean; video: boolean; target?: Capability; notice: string }> {
  const { auth, platform, path, name, identified, embedded, projectDigest } = params;
  const data = await fetchAuthenticatedJson<Capability>(auth, path, {
    method: "POST",
    cache: "no-store",
    signal: AbortSignal.timeout(12000),
    body: JSON.stringify({ op: "availability", projectDigest }),
  });
  if (data.reason === "LAB_RESOURCE_PRESSURE") {
    return { ok: false, video: false, notice: formatSimulatorError({ code: data.reason }) };
  }
  const canPlay = !!data.video && (await supportsVideo(platform));
  if (projectDigest !== undefined && (platform === "ios" || data.digest !== projectDigest)) {
    return {
      ok: false,
      video: false,
      notice: "当前项目构建尚未就绪或已更新，请重新检测或重新构建。",
    };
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
  const fallbackUnavailable = embedded
    ? platform === "ios"
      ? "iOS 预览暂不可用，需配置 Mac 节点。"
      : `暂未就绪，请检查${name}模拟器配置。`
    : `尚未配置${name}模拟器节点。`;
  return {
    ok,
    video: ok && canPlay,
    target: data,
    notice: ok ? "" : data.setup || fallbackUnavailable,
  };
}

export function pointerToDevicePoint(
  e: PointerEvent<HTMLElement>,
  platform: Platform,
): Point | undefined {
  const { width, height } = profile(platform);
  const b = e.currentTarget.getBoundingClientRect();
  if (b.width <= 0 || b.height <= 0) return;
  const x = Math.floor(((e.clientX - b.left) * width) / b.width);
  const y = Math.floor(((e.clientY - b.top) * height) / b.height);
  if (x >= 0 && x < width && y >= 0 && y < height) return [x, y];
}

export function computeWheelSwipe(width: number, height: number, deltaY: number): number[] {
  const cx = Math.round(width / 2);
  const cy = Math.round(height / 2);
  const half = Math.round(
    Math.min(height * 0.28, Math.max(height * 0.14, Math.abs(deltaY) * 1.4)) / 2,
  );
  const startY = deltaY >= 0 ? Math.min(height - 20, cy + half) : Math.max(20, cy - half);
  const endY = deltaY >= 0 ? Math.max(20, cy - half) : Math.min(height - 20, cy + half);
  return [cx, startY, cx, endY];
}

function dataUrlToFile(dataUrl: string, filename: string): File | undefined {
  const comma = dataUrl.indexOf(",");
  if (comma === -1) return undefined;
  const meta = dataUrl.slice(0, comma);
  const mime = /^data:([^;]+);base64$/i.exec(meta)?.[1] ?? "image/png";
  try {
    const binary = atob(dataUrl.slice(comma + 1));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new File([bytes], filename, { type: mime });
  } catch {
    return undefined;
  }
}

export async function captureSimulatorScreenshot(
  streaming: boolean,
  canvasEl: HTMLCanvasElement | null,
  pictureSrc?: string,
): Promise<File | undefined> {
  const filename = "simulator-screenshot.png";
  if (streaming && canvasEl) {
    if (typeof canvasEl.toBlob === "function") {
      const blob = await new Promise<Blob | null>((resolve) => {
        try {
          canvasEl.toBlob((b) => resolve(b), "image/png");
        } catch {
          resolve(null);
        }
      });
      if (blob && blob.size > 0) {
        return new File([blob], filename, { type: "image/png" });
      }
    }
    try {
      const dataUrl = canvasEl.toDataURL("image/png");
      if (dataUrl.startsWith("data:image/")) {
        return dataUrlToFile(dataUrl, filename);
      }
    } catch {
      return undefined;
    }
    return undefined;
  }
  if (pictureSrc && pictureSrc.startsWith("data:")) {
    return dataUrlToFile(pictureSrc, filename);
  }
  return undefined;
}

export function buildCommandBody(
  op: "enable" | "disable" | "tap" | "swipe" | "longpress" | "back" | "text" | "key",
  sessionSeq: number,
  payload?: { points?: number[]; seq?: number; text?: string; key?: DeviceKey },
): Record<string, unknown> {
  if (op === "disable") return {};
  if (op === "enable") return { seq: sessionSeq };
  const seq = payload?.seq ?? sessionSeq;
  if (op === "text") return { seq, text: payload!.text };
  if (op === "key") return { seq, key: payload!.key };
  return { seq, points: payload?.points ?? [] };
}

export function deriveSimulatorStatus(params: {
  active: boolean;
  state?: Snapshot;
  busy: boolean;
  fresh: boolean;
}): { status: string; statusTone: "neutral" | "success" | "accent"; currentStage: keyof typeof SIMULATOR_STAGES; progressPct: number } {
  const { active, state, busy, fresh } = params;
  const currentStage = state?.stage ?? "allocating";
  const progressPct = active ? SIMULATOR_STAGE_PROGRESS[currentStage] : 0;
  const status = !active
    ? "未启动"
    : !state
      ? SIMULATOR_STAGES.allocating
      : state.stage !== "ready"
        ? SIMULATOR_STAGES[state.stage]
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
  return { status, statusTone, currentStage, progressPct };
}

export function buildAiFixPrompt(params: {
  platformName: string;
  appName?: string;
  reason?: string;
  diagnostics?: SimulatorDiagnostics | null;
  fallbackLogs?: string[];
}): string {
  const { platformName, appName, reason, diagnostics, fallbackLogs } = params;
  const parts: string[] = [];
  if (reason) {
    parts.push(`当前${platformName}模拟器出现异常（${reason}），请结合截图和日志帮我排查并修复。`);
  } else {
    parts.push(`这是当前${platformName}模拟器画面，请帮我排查并修复问题。`);
  }
  if (appName) {
    parts.push(`应用：${appName}`);
  }
  const errLine = diagnostics?.lastError?.trim();
  if (errLine && errLine !== reason) {
    parts.push(`最近报错：${errLine}`);
  }
  const rawLogs =
    diagnostics?.logs && diagnostics.logs.length > 0 ? diagnostics.logs : (fallbackLogs ?? []);
  const tailLines = rawLogs
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-12);
  if (tailLines.length > 0) {
    const joined = tailLines.join("\n").slice(-1500);
    parts.push(`最近运行日志：\n\`\`\`text\n${joined}\n\`\`\``);
  }
  return parts.join("\n");
}
