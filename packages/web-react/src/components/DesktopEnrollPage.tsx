import { CheckCircle2, ExternalLink, Laptop, RefreshCw } from "lucide-react";
import { useRef, useState } from "react";
import { BrandMark } from "./BrandMark";
import { Alert, Button } from "./ui";
import { ApiError, api, apiErrorMessage } from "../lib/api";
import { BRAND } from "../lib/brand";
import type { AuthSession } from "../lib/types";

/** RFC 4122 UUID（含常见变体位）。非法值一律当「链接无效」，不发请求。 */
export const ENROLLMENT_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const ENROLL_CALLBACK_PREFIX = "openclaude://enroll/callback?";

export function parseEnrollmentId(search = location.search): string | null {
  const raw = new URLSearchParams(search).get("enrollment_id")?.trim() ?? "";
  if (!ENROLLMENT_ID_RE.test(raw)) return null;
  return raw.toLowerCase();
}

/** 可选计算机名：auth_url 默认不带，缺则整段不渲染。 */
export function parsePublicName(search = location.search): string | null {
  const raw = new URLSearchParams(search).get("public_name")?.trim() ?? "";
  return raw ? raw.slice(0, 128) : null;
}

/** 可测缝：生产仍走 window.location.assign，测试 spy 此对象。 */
export const enrollNavigation = {
  assign(url: string): void {
    window.location.assign(url);
  },
};

export function openEnrollDeepLink(url: string): void {
  enrollNavigation.assign(url);
}

function enrollErrorCopy(err: unknown): { message: string; deviceLimit: boolean } {
  if (err instanceof ApiError) {
    if (err.status === 403 || err.code === "DESKTOP_NOT_ENTITLED") {
      return { message: "本地模式尚未对你的账号开放", deviceLimit: false };
    }
    if (err.status === 409 && err.code === "DEVICE_LIMIT") {
      return { message: "你已有一台电脑处于本地模式，请先在设置中解绑", deviceLimit: true };
    }
    if (err.status === 409 && err.code === "ENROLL_INVALID") {
      return { message: `链接已过期，请在 ${BRAND.nameEn} 里重新发起`, deviceLimit: false };
    }
    if (err.status === 404) {
      return { message: "本地模式未启用", deviceLimit: false };
    }
    if (err.status === 429 || err.code === "RATE_LIMITED") {
      return { message: "操作过于频繁，请稍后再试", deviceLimit: false };
    }
  }
  return { message: apiErrorMessage(err, "确认这台电脑失败"), deviceLimit: false };
}

function isEnrollCallback(url: string): boolean {
  return url.startsWith(ENROLL_CALLBACK_PREFIX);
}

type Phase = "idle" | "returning" | "done-no-link";

/**
 * `/desktop/enroll?enrollment_id=` 确认页。不自动确认；成功后只把 code 放进深链，
 * 不写入页面文本、history 或 sessionStorage。
 */
export function DesktopEnrollPage({ auth }: { auth: AuthSession }) {
  const enrollmentId = parseEnrollmentId();
  const publicName = parsePublicName();
  const [phase, setPhase] = useState<Phase>("idle");
  const [busy, setBusy] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deviceLimit, setDeviceLimit] = useState(false);
  const deepLinkRef = useRef<string | null>(null);

  function cancel() {
    // 与深链同走 enrollNavigation 这条可测缝(测试 spy 它;生产仍是 location.assign)。
    enrollNavigation.assign("/");
  }

  function reopenApp() {
    const link = deepLinkRef.current;
    if (link) openEnrollDeepLink(link);
  }

  function applyConfirmResult(result: { deepLink: string | null }) {
    const link = result.deepLink;
    if (!link || !isEnrollCallback(link)) {
      setPhase("done-no-link");
      return;
    }
    deepLinkRef.current = link;
    setPhase("returning");
    openEnrollDeepLink(link);
  }

  async function confirm() {
    if (!enrollmentId || busy || phase === "returning") return;
    setBusy(true);
    setError(null);
    setDeviceLimit(false);
    try {
      const result = await api.confirmDesktopEnroll(auth, enrollmentId);
      applyConfirmResult(result);
    } catch (err) {
      const copy = enrollErrorCopy(err);
      setError(copy.message);
      setDeviceLimit(copy.deviceLimit);
    } finally {
      setBusy(false);
    }
  }

  async function replaceOldDeviceAndConfirm() {
    if (!enrollmentId || busy || phase === "returning") return;
    setBusy(true);
    setReplacing(true);
    setError(null);
    try {
      await api.revokeDesktopDevice(auth);
      setDeviceLimit(false);
      const result = await api.confirmDesktopEnroll(auth, enrollmentId);
      applyConfirmResult(result);
    } catch (err) {
      const copy = enrollErrorCopy(err);
      setError(copy.message);
      setDeviceLimit(copy.deviceLimit);
    } finally {
      setBusy(false);
      setReplacing(false);
    }
  }

  return (
    <div className="relative h-full overflow-y-auto bg-bg text-fg">
      <div className="flex min-h-full items-center justify-center px-5 py-12">
        <main className="w-full max-w-[420px] animate-in">
          <div className="mb-7 flex flex-col items-center text-center">
            <BrandMark className="mb-4 size-12" fontSize="text-2xl" />
            <h1 className="text-2xl font-semibold tracking-tight text-fg">确认这台电脑</h1>
            <p className="mt-1.5 text-title text-muted">
              {BRAND.nameEn} · {BRAND.tagline}
            </p>
          </div>

          <div className="oc-surface-card flex flex-col gap-4 rounded-2xl p-6">
            {!enrollmentId ? (
              // 只有一句「链接无效」会把人卡在卡片里:说清怎么办 + 给一个出口。
              <Alert
                tone="danger"
                action={
                  <Button type="button" variant="secondary" onClick={cancel}>
                    返回首页
                  </Button>
                }
              >
                链接无效，请回到 {BRAND.nameEn} 里重新发起「本地模式」登记。
              </Alert>
            ) : phase === "returning" ? (
              <div className="flex flex-col gap-4">
                <div className="oc-callout oc-callout-success flex items-center gap-3 rounded-lg p-3.5">
                  <span className="oc-icon-badge oc-icon-badge-success h-8 w-8 rounded-sm" aria-hidden>
                    <CheckCircle2 size={16} strokeWidth={1.75} />
                  </span>
                  <p role="status" className="text-body font-medium text-fg">
                    正在返回 {BRAND.nameEn}…
                  </p>
                </div>
                <Button type="button" variant="primary" className="w-full" onClick={reopenApp}>
                  <ExternalLink size={14} strokeWidth={1.75} />
                  打开 {BRAND.nameEn}
                </Button>
                <div
                  data-testid="enroll-returning-guidance"
                  className="oc-surface-recessed flex flex-col gap-1.5 rounded-xl px-3.5 py-3 text-caption leading-relaxed text-muted"
                >
                  <p className="font-medium text-fg">浏览器没有自动唤起桌面端？</p>
                  <p>
                    1. 请检查浏览器顶部或地址栏弹窗，允许打开{" "}
                    <span className="font-mono text-fg">openclaude://</span> 链接。
                  </p>
                  <p>2. 点击上方「打开 {BRAND.nameEn}」重试唤起，或手动切回已打开的桌面端窗口。</p>
                </div>
              </div>
            ) : phase === "done-no-link" ? (
              <div className="oc-callout oc-callout-success flex items-center gap-3 rounded-lg p-3.5">
                <span className="oc-icon-badge oc-icon-badge-success h-8 w-8 rounded-sm" aria-hidden>
                  <CheckCircle2 size={16} strokeWidth={1.75} />
                </span>
                <p role="status" className="text-body font-medium text-fg">
                  确认成功，请回到应用继续。
                </p>
              </div>
            ) : (
              <>
                <div className="flex items-start gap-3">
                  <span className="oc-icon-badge oc-icon-badge-accent h-9 w-9 rounded-md" aria-hidden>
                    <Laptop size={18} strokeWidth={1.75} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-body font-medium leading-6 text-fg">
                      {BRAND.nameEn} 想把这台电脑注册为你的本地运行环境
                    </p>
                    <p className="mt-0.5 text-caption text-muted">
                      确认后仅授权本机客户端与你的账号建立安全连接。
                    </p>
                  </div>
                </div>
                {publicName ? (
                  <div className="oc-surface-recessed flex items-center justify-between gap-2 rounded-lg px-3.5 py-2.5">
                    <span className="text-caption font-medium text-muted">设备标识</span>
                    <p className="truncate font-mono text-meta font-medium text-fg">
                      计算机名：{publicName}
                    </p>
                  </div>
                ) : null}
                {error ? (
                  <Alert
                    tone="danger"
                    data-device-limit={deviceLimit ? "true" : "false"}
                    action={
                      deviceLimit ? (
                        <Button
                          type="button"
                          variant="primary"
                          size="sm"
                          loading={replacing}
                          disabled={busy}
                          onClick={() => void replaceOldDeviceAndConfirm()}
                        >
                          <RefreshCw size={13.5} strokeWidth={1.85} aria-hidden="true" />
                          解绑旧设备并绑定这台电脑
                        </Button>
                      ) : undefined
                    }
                  >
                    {error}
                  </Alert>
                ) : null}
                <div className="mt-1 flex flex-col gap-2">
                  <Button
                    type="button"
                    variant="primary"
                    className="w-full"
                    loading={busy}
                    disabled={busy}
                    onClick={() => void confirm()}
                  >
                    确认这台电脑
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    className="w-full"
                    disabled={busy}
                    onClick={cancel}
                  >
                    取消
                  </Button>
                </div>
              </>
            )}
          </div>
        </main>
      </div>
    </div>
  );
}
