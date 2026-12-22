import { CheckCircle2, ExternalLink, Laptop } from "lucide-react";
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
      return { message: "当前账号暂未开通「我的电脑」功能", deviceLimit: false };
    }
    if (err.status === 409 && err.code === "DEVICE_LIMIT") {
      return { message: "绑定的电脑已达上限，请先到「设置 → 我的电脑」移除不再使用的电脑。", deviceLimit: true };
    }
    if (err.status === 409 && err.code === "ENROLL_INVALID") {
      return { message: `授权链接已过期，请在${BRAND.name}桌面版里重新发起`, deviceLimit: false };
    }
    if (err.status === 404) {
      return { message: "当前服务暂未开放「我的电脑」功能", deviceLimit: false };
    }
    if (err.status === 429 || err.code === "RATE_LIMITED") {
      return { message: "操作过于频繁，请稍后再试", deviceLimit: false };
    }
    if (err.code === "DESKTOP_KILLSWITCH") {
      return { message: "本机连接服务正在临时维护，请稍后再试或先在云端对话", deviceLimit: false };
    }
  }
  return { message: apiErrorMessage(err, "授权这台电脑失败，请重试"), deviceLimit: false };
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

  return (
    <div className="relative h-full overflow-y-auto bg-bg text-fg">
      <div className="flex min-h-full items-center justify-center px-5 py-12">
        <main className="w-full max-w-[420px] animate-in">
          <div className="mb-7 flex flex-col items-center text-center">
            <BrandMark className="mb-4 size-12" fontSize="text-2xl" />
            <h1 className="text-2xl font-semibold tracking-tight text-fg">授权这台电脑</h1>
            <p className="mt-1.5 text-title text-muted">
              {BRAND.name} · {BRAND.tagline}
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
                链接无效，请回到{BRAND.name}桌面版里重新开启「我的电脑」连接。
              </Alert>
            ) : phase === "returning" ? (
              <div className="flex flex-col gap-4">
                <div className="oc-callout oc-callout-success flex items-center gap-3 rounded-lg p-3.5">
                  <span className="oc-icon-badge oc-icon-badge-success h-8 w-8 rounded-sm" aria-hidden>
                    <CheckCircle2 size={16} strokeWidth={1.75} />
                  </span>
                  <p role="status" className="text-body font-medium text-fg">
                    授权完成，正在返回{BRAND.name}…
                  </p>
                </div>
                <Button type="button" variant="primary" className="w-full" onClick={reopenApp}>
                  <ExternalLink size={14} strokeWidth={1.75} />
                  打开{BRAND.name}桌面版
                </Button>
                <div
                  data-testid="enroll-returning-guidance"
                  className="oc-surface-recessed flex flex-col gap-1.5 rounded-xl px-3.5 py-3 text-caption leading-relaxed text-muted"
                >
                  <p className="font-medium text-fg">浏览器没有自动打开桌面版？</p>
                  <p>
                    1. 请检查浏览器顶部或地址栏弹窗，允许打开{BRAND.name}桌面版。
                  </p>
                  <p>2. 点击上方「打开{BRAND.name}桌面版」重试，或直接切回已打开的桌面版窗口。</p>
                </div>
              </div>
            ) : phase === "done-no-link" ? (
              <div className="oc-callout oc-callout-success flex items-center gap-3 rounded-lg p-3.5">
                <span className="oc-icon-badge oc-icon-badge-success h-8 w-8 rounded-sm" aria-hidden>
                  <CheckCircle2 size={16} strokeWidth={1.75} />
                </span>
                <p role="status" className="text-body font-medium text-fg">
                  授权完成，请返回{BRAND.name}桌面版继续。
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
                      允许{BRAND.name}在这台电脑上读写你选择的文件夹
                    </p>
                    <p className="mt-0.5 text-caption text-muted">
                      授权完成后将自动返回{BRAND.name}，随时可在「我的电脑」中暂停或移除。
                    </p>
                  </div>
                </div>
                {publicName ? (
                  <div className="oc-surface-recessed flex items-center justify-between gap-2 rounded-lg px-3.5 py-2.5">
                    <span className="text-caption font-medium text-muted">电脑名称</span>
                    <p className="truncate font-mono text-meta font-medium text-fg">
                      {publicName}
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
                          disabled={busy}
                          onClick={() => enrollNavigation.assign("/?panel=settings&section=devices")}
                        >
                          管理我的电脑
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
                    授权这台电脑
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
