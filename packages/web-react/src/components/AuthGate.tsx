import { ArrowLeft, ArrowRight, Check, MailCheck } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import type { Theme } from "../hooks/useTheme";
import { authErrorMessage } from "../lib/api";
import { BRAND } from "../lib/brand";
import { isRunningInDesktopApp } from "../lib/desktopClientEnv";
import { cn } from "../lib/utils";
import { BrandMark } from "./BrandMark";
import { DesktopAuthScreen } from "./DesktopAuthScreen";
import { TERMS_VERSION } from "../lib/legal";
import {
  LOGIN_PENDING_TIMEOUT_MS,
  LegalLinks,
  PUBLIC_CFG_ERROR_TEXT,
  PasswordInput,
  TOUCH_TEXT_BTN,
} from "./landing/AuthGateParts";
import { ThemeToggle } from "./ThemeToggle";
import { TurnstileWidget } from "./TurnstileWidget";
import { DesktopDownloadLink } from "./DesktopDownloadLink";
import { Alert, Button, Input, Spinner } from "./ui";

/** 占位 token：canary 开启 TURNSTILE_TEST_BYPASS 时发它即可过（服务端 bypass 接受任意串）。*/
const BYPASS_TOKEN = "bypass";

/** 多模式鉴权表层：登录 / 注册 / 邮箱验证 / 忘记密码 / 重置密码。 */
export type AuthMode = "login" | "register" | "verify" | "forgot" | "reset";

const MIN_PW = 8;

export function AuthGate({
  onLogin,
  onRegister,
  onVerifyEmail,
  onResendVerification,
  onRequestReset,
  onConfirmReset,
  loading,
  error,
  onRetrySession,
  onBack,
  theme,
  onCycleTheme,
  turnstileBypass,
  turnstileSiteKey,
  publicCfgError,
  onRetryPublicConfig,
  allowRegistration = true,
  requireEmailVerified = false,
  initialMode = "login",
  resetToken,
  hideFooterPromo = false,
  disableDesktopScreen = false,
  topBanner,
}: {
  // 第三参为 Turnstile token：canary(bypass=true)发占位串 'bypass'；生产(bypass=false)为真
  // widget token；config 未就绪(undefined)时点击只登记登录意图，绝不提交或发占位 token。
  onLogin: (email: string, password: string, turnstileToken: string) => void;
  /** 注册（返回 verifyEmailSent 决定是否进入验证步）。 */
  onRegister?: (input: {
    email: string;
    password: string;
    displayName?: string;
    turnstileToken: string;
    /** 用户勾选同意的协议版本（lib/legal TERMS_VERSION），后端落 users 留证。 */
    termsVersion: string;
  }) => Promise<{ verifyEmailSent: boolean }>;
  /** 邮箱验证（6 位验证码）。成功后父组件应写入 session 并卸载本页。 */
  onVerifyEmail?: (email: string, code: string) => Promise<void>;
  /** 重发验证码。emailSent===false 时展示发送失败且不开冷却。void 视为成功(兼容旧 mock)。 */
  onResendVerification?: (email: string) => Promise<{ emailSent?: boolean } | void>;
  /** 发起密码重置（发重置邮件）。 */
  onRequestReset?: (email: string, turnstileToken: string) => Promise<void>;
  /** 用邮件 token 完成密码重置。 */
  onConfirmReset?: (token: string, newPassword: string) => Promise<void>;
  loading?: boolean;
  error?: string | null;
  /** Recover a valid refresh-cookie session after a transient boot fault. */
  onRetrySession?: () => void;
  onBack?: () => void;
  theme: Theme;
  onCycleTheme: () => void;
  /** GET /api/public/config 的 turnstile_bypass；undefined=config 尚未加载。*/
  turnstileBypass?: boolean;
  /** GET /api/public/config 的 turnstile_site_key（!bypass 时 render widget）。*/
  turnstileSiteKey?: string;
  /** GET /api/public/config 连续重试仍失败时置 true，解除无限等待并展示显式重试入口。 */
  publicCfgError?: boolean;
  /** 登录意图发生时立即重新加载公开安全配置，不改变或绕过现有 Turnstile 门禁。 */
  onRetryPublicConfig?: () => void;
  /** 是否允许注册（公开配置 allow_registration）；false 时隐藏注册入口。 */
  allowRegistration?: boolean;
  /** 是否强制邮箱验证后才能登录（公开配置 require_email_verified）。 */
  requireEmailVerified?: boolean;
  /** 初始模式：登录页与「免费开始」入口均用 login，重置链接用 reset。 */
  initialMode?: AuthMode;
  resetToken?: string;
  hideFooterPromo?: boolean;
  disableDesktopScreen?: boolean;
  topBanner?: ReactNode;
}) {
  const runningInDesktop = isRunningInDesktopApp();
  const [desktopEmailFormOpen, setDesktopEmailFormOpen] = useState(false);
  const [mode, setMode] = useState<AuthMode>(initialMode);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPw, setConfirmPw] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [code, setCode] = useState("");
  const [newPw, setNewPw] = useState("");
  const [newPwConfirm, setNewPwConfirm] = useState("");
  // 真实 Turnstile token（仅 !bypass 且 widget onSuccess 后非空）。
  const [token, setToken] = useState<string | null>(null);
  // config 未知时允许用户点一次登录：凭据快照等安全配置/token 就绪后恰好消费一次。
  const pendingLoginRef = useRef<{ email: string; password: string } | null>(null);
  const [loginPending, setLoginPending] = useState(false);
  const [loginWaitTimedOut, setLoginWaitTimedOut] = useState(false);
  // 非 login 子流程的自管 loading / 错误 / 成功提示（login 仍用上层 loading/error props）。
  const [busy, setBusy] = useState(false);
  const [localErr, setLocalErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [resetSent, setResetSent] = useState(false);
  const [cooldown, setCooldown] = useState(0); // 重发验证码冷却秒数
  // 注册页协议勾选：默认不勾选（监管要求不得默认同意），未勾选提交时给出明确提示
  // 而非禁用按钮——可发现性优于静默禁用。登录页走「登录即代表同意」文案式（业界 Web 端惯例）。
  const [agreeTerms, setAgreeTerms] = useState(false);
  const [turnstileErr, setTurnstileErr] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  // ── Turnstile 三态 fail-closed（与历史一致）──────────────────────────────
  const bypassKnown = typeof turnstileBypass === "boolean";
  const needsWidget = turnstileBypass === false;
  const submitToken = turnstileBypass === true ? BYPASS_TOKEN : token;
  // 仅 login/register/forgot 需要人机验证；verify(用验证码)/reset(用邮件 token)不需要。
  const modeNeedsTurnstile = mode === "login" || mode === "register" || mode === "forgot";
  const turnstileReady = bypassKnown && (turnstileBypass === true || !!token);

  function clearPendingLogin() {
    pendingLoginRef.current = null;
    setLoginPending(false);
  }

  useEffect(() => {
    if (bypassKnown) {
      setLoginWaitTimedOut(false);
      return;
    }
    if (publicCfgError) {
      pendingLoginRef.current = null;
      setLoginPending(false);
    }
  }, [bypassKnown, publicCfgError]);

  useEffect(() => {
    if (!loginPending) return;
    const timer = window.setTimeout(() => {
      pendingLoginRef.current = null;
      setLoginPending(false);
      setLoginWaitTimedOut(true);
    }, LOGIN_PENDING_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [loginPending]);

  // 切换模式：复位瞬时态（token/错误/提示/busy），保留已填的 email/password 便于衔接。
  // opGen 递增 → 让任何在途异步提交的迟到回调失效（防旧请求劫持新模式）。
  function go(next: AuthMode) {
    opGen.current += 1;
    clearPendingLogin();
    setMode(next);
    setLocalErr(null);
    setNotice(null);
    setToken(null);
    setTurnstileErr(false);
    setBusy(false);
    setResetSent(false);
  }

  // 重发验证码冷却倒计时：effect 驱动，自清理、卸载安全（无悬挂 interval）。
  useEffect(() => {
    if (cooldown <= 0) return;
    const t = window.setTimeout(() => setCooldown((c) => c - 1), 1000);
    return () => window.clearTimeout(t);
  }, [cooldown]);

  // 卸载/换代守卫：异步提交（注册/验证/重置等）的迟到回调，若组件已卸载或期间用户已切模式/
  // 重新提交（opGen 递增），一律丢弃 —— 杜绝卸载后 setState 与「旧请求劫持新模式」。
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const opGen = useRef(0);
  // 当前回调是否仍有效（组件在挂载且本次操作未被新操作/模式切换取代）。
  const alive = (gen: number) => mountedRef.current && opGen.current === gen;

  // 配置确认禁止注册后，若仍停在注册表单（如 initialMode=register 或用户切到注册页），硬兜底回登录。
  // opGen 递增：万一 config 动态刷新时有在途注册请求，迟到回调一并失效。
  useEffect(() => {
    if (mode === "register" && !allowRegistration) {
      opGen.current += 1;
      setMode("login");
      setLocalErr(null);
      setNotice("当前暂未开放注册，可先登录已有账号。");
    }
  }, [mode, allowRegistration]);

  const busyNow = mode === "login" ? !!loading : busy;
  const shownErr = mode === "login" ? error || localErr : localErr;

  // config 未知时用户已点登录：等待 bypass 或真 widget token 就绪后，先原子消费 intent
  // 再提交。ref 先清空可抵御 StrictMode/effect 重跑，绝不重复登录。
  useEffect(() => {
    if (mode !== "login" || busyNow || !turnstileReady || !submitToken) return;
    const pending = pendingLoginRef.current;
    if (!pending) return;
    pendingLoginRef.current = null;
    setLoginPending(false);
    onLogin(pending.email, pending.password, submitToken);
  }, [mode, busyNow, turnstileReady, submitToken, onLogin]);

  // ── 各模式提交 ───────────────────────────────────────────────────────────
  function submitLogin() {
    const normalizedEmail = email.trim();
    if (busyNow || loginPending || !normalizedEmail || !password) return;
    if (!turnstileReady || !submitToken) {
      if (!bypassKnown) {
        setLoginWaitTimedOut(false);
        pendingLoginRef.current = { email: normalizedEmail, password };
        setLoginPending(true);
        onRetryPublicConfig?.();
      }
      return;
    }
    onLogin(normalizedEmail, password, submitToken);
  }

  async function submitRegister() {
    // 配置确认禁止注册时拒绝提交（与隐藏入口 + 模式兜底配合，三重 fail-closed）。
    if (!onRegister || !allowRegistration) return;
    setLocalErr(null);
    if (password.length < MIN_PW) {
      setLocalErr(`密码至少 ${MIN_PW} 位`);
      return;
    }
    if (password !== confirmPw) {
      setLocalErr("两次输入的密码不一致");
      return;
    }
    if (!agreeTerms) {
      setLocalErr("请先阅读并勾选同意《用户协议》与《隐私政策》");
      return;
    }
    if (!turnstileReady || !submitToken) return;
    const gen = ++opGen.current;
    setBusy(true);
    try {
      const r = await onRegister({
        email: email.trim(),
        password,
        displayName: displayName.trim() || undefined,
        turnstileToken: submitToken,
        termsVersion: TERMS_VERSION,
      });
      if (!alive(gen)) return;
      if (requireEmailVerified || r.verifyEmailSent) {
        go("verify");
        setNotice(
          r.verifyEmailSent
            ? `验证码已发送至 ${email.trim()}，请查收（含垃圾箱）。`
            : "账号已创建，但验证邮件发送失败，请点下方重新发送。",
        );
        setCooldown(60);
      } else {
        go("login");
        setNotice("注册成功，请登录。");
      }
    } catch (e) {
      if (!alive(gen)) return;
      setBusy(false);
      setLocalErr(authErrorMessage(e, "注册失败，请重试。"));
    }
  }

  async function submitVerify() {
    if (!onVerifyEmail) return;
    setLocalErr(null);
    if (!/^\d{6}$/.test(code.trim())) {
      setLocalErr("请输入 6 位数字验证码");
      return;
    }
    const gen = ++opGen.current;
    setBusy(true);
    try {
      await onVerifyEmail(email.trim(), code.trim());
      if (!alive(gen)) return;
      // 后端已签发 session;useAuth 写入后本页卸载。不再 go("login") 强迫二次登录。
      setBusy(false);
    } catch (e) {
      if (!alive(gen)) return;
      setBusy(false);
      setLocalErr(authErrorMessage(e, "验证失败，请检查验证码。"));
    }
  }

  async function resendCode() {
    if (!onResendVerification || cooldown > 0) return;
    setLocalErr(null);
    const gen = opGen.current;
    try {
      const r = await onResendVerification(email.trim());
      if (!alive(gen)) return;
      if (r && r.emailSent === false) {
        setLocalErr("发送失败，请稍后重试或更换邮箱");
        return;
      }
      setNotice("验证码已重新发送，请查收。");
      setCooldown(60);
    } catch (e) {
      if (!alive(gen)) return;
      setLocalErr(authErrorMessage(e, "发送失败，请稍后再试。"));
    }
  }

  async function submitForgot() {
    if (!onRequestReset) return;
    setLocalErr(null);
    if (!email.trim()) {
      setLocalErr("请输入邮箱");
      return;
    }
    if (!turnstileReady || !submitToken) return;
    const gen = ++opGen.current;
    setBusy(true);
    try {
      await onRequestReset(email.trim(), submitToken);
      if (!alive(gen)) return;
      setBusy(false);
      setResetSent(true);
    } catch (e) {
      if (!alive(gen)) return;
      setBusy(false);
      setLocalErr(authErrorMessage(e, "发送失败，请重试。"));
    }
  }

  async function submitReset() {
    if (!onConfirmReset || !resetToken) return;
    setLocalErr(null);
    if (newPw.length < MIN_PW) {
      setLocalErr(`新密码至少 ${MIN_PW} 位`);
      return;
    }
    if (newPw !== newPwConfirm) {
      setLocalErr("两次输入的密码不一致");
      return;
    }
    const gen = ++opGen.current;
    setBusy(true);
    try {
      await onConfirmReset(resetToken, newPw);
      if (!alive(gen)) return;
      // 清掉 URL 上的重置 token，回到登录。
      try {
        window.history.replaceState({}, "", "/");
      } catch {
        /* ignore */
      }
      go("login");
      setNotice("密码已重置，请用新密码登录。");
    } catch (e) {
      if (!alive(gen)) return;
      setBusy(false);
      setLocalErr(authErrorMessage(e, "重置失败，链接可能已过期，请重新申请。"));
    }
  }

  const titles: Record<AuthMode, { h: string; sub: string }> = {
    login: { h: `欢迎使用 ${BRAND.name}`, sub: `${BRAND.nameEn} · ${BRAND.tagline}` },
    register: { h: "创建账号", sub: "注册即可免费开始，每月赠 300 积分" },
    verify: { h: "验证邮箱", sub: `验证码已发往 ${email.trim() || "你的邮箱"}` },
    forgot: { h: "找回密码", sub: "输入注册邮箱，我们发你一个重置链接" },
    reset: { h: "设置新密码", sub: "为你的账号设置一个新密码" },
  };

  // 真 widget 仅在需要人机验证的模式渲染；token 拿到前禁用提交。
  const emptySiteKey = needsWidget && !turnstileSiteKey;
  function retryTurnstile() {
    setTurnstileErr(false);
    setToken(null);
    setRetryNonce((n) => n + 1);
    if (emptySiteKey) onRetryPublicConfig?.();
  }
  const widget = modeNeedsTurnstile && needsWidget && (
    <div className="flex justify-center">
      <TurnstileWidget
        key={`${mode}:${retryNonce}`}
        siteKey={turnstileSiteKey ?? ""}
        theme={theme === "system" ? "auto" : theme}
        onToken={(t) => {
          setTurnstileErr(false);
          setToken(t);
        }}
        onExpire={() => setToken(null)}
        onError={() => {
          setToken(null);
          setTurnstileErr(true);
        }}
      />
    </div>
  );
  const showPublicCfgError = !bypassKnown && Boolean(publicCfgError || loginWaitTimedOut);
  function retryPublicConfig() {
    setLoginWaitTimedOut(false);
    setLocalErr(null);
    onRetryPublicConfig?.();
  }
  const publicCfgFail = modeNeedsTurnstile && showPublicCfgError && (
    <Alert
      tone="danger"
      density="compact"
      action={
        <Button type="button" variant="secondary" onClick={retryPublicConfig}>
          重新加载
        </Button>
      }
    >
      {PUBLIC_CFG_ERROR_TEXT}
    </Alert>
  );
  const turnstileFail = modeNeedsTurnstile && (turnstileErr || emptySiteKey) && (
    <Alert
      tone="danger"
      density="compact"
      action={
        <Button type="button" variant="secondary" onClick={retryTurnstile}>
          重试
        </Button>
      }
    >
      验证加载失败
    </Alert>
  );
  const turnstileGate = modeNeedsTurnstile && !bypassKnown ? (
    showPublicCfgError ? null : (
      <output className="flex items-center justify-center gap-2 text-body text-muted">
        <Spinner size={15} />
        <span>{mode === "login" ? "正在准备登录…" : "正在加载安全验证…"}</span>
      </output>
    )
  ) : (
    widget
  );

  const turnstileWaitingHint =
    modeNeedsTurnstile &&
    bypassKnown &&
    needsWidget &&
    !turnstileReady &&
    !turnstileErr &&
    !emptySiteKey && (
      <p className="text-center text-caption text-faint">
        请先完成上方人机验证后再继续
      </p>
    );

  const conflictOnRegister = mode === "register" && !!shownErr && shownErr.includes("该邮箱已注册");
  const errBox = shownErr && (
    <Alert
      tone="danger"
      density="compact"
      aria-live="assertive"
      className="rounded-xl px-3.5 py-2.5"
    >
      <span className="text-danger">{shownErr}</span>
      {conflictOnRegister && onRequestReset && (
        <>
          {" "}
          <button
            type="button"
            onClick={() => go("forgot")}
            className={cn("font-medium text-danger underline decoration-danger/60 underline-offset-2", TOUCH_TEXT_BTN)}
          >
            忘记密码？
          </button>
        </>
      )}
    </Alert>
  );
  const noticeBox = notice && (
    <div
      role="status"
      aria-live="polite"
      className="flex items-start gap-2 rounded-xl border border-success/30 bg-success-soft px-3.5 py-2.5 text-body text-success"
    >
      <Check size={15} className="mt-0.5 shrink-0" />
      <span>{notice}</span>
    </div>
  );

  if (runningInDesktop && !disableDesktopScreen && mode === "login" && !desktopEmailFormOpen) {
    return (
      <DesktopAuthScreen theme={theme} onCycleTheme={onCycleTheme} onUseEmailPassword={() => setDesktopEmailFormOpen(true)} error={shownErr} onRetrySession={onRetrySession} />
    );
  }
  const showTopLeftBack = mode !== "reset" && (mode === "login" ? !runningInDesktop && Boolean(onBack) : true);

  return (
    <div className="relative flex h-full flex-col overflow-y-auto bg-bg">
      <div
        aria-hidden
        className="pointer-events-none fixed inset-0 opacity-70"
        style={{
          background:
            "radial-gradient(60% 50% at 50% -10%, color-mix(in srgb, var(--accent) 16%, transparent), transparent 70%)",
        }}
      />
      <header className="relative z-10 w-full shrink-0 pt-[env(safe-area-inset-top,0px)]">
        <div className="flex items-center justify-between px-4 py-3">
          <div>
            {showTopLeftBack && (
              <Button
                variant="ghost"
                size="sm"
                onClick={mode === "login" ? onBack : () => go("login")}
                className="oc-spring-press gap-1.5 text-muted"
              >
                <ArrowLeft size={15} />
                {mode === "login" ? "返回首页" : "返回登录"}
              </Button>
            )}
          </div>
          <ThemeToggle theme={theme} onCycle={onCycleTheme} />
        </div>
      </header>

      {/* 滚动容器内居中：内容短则垂直居中，内容高(注册4字段/小屏)则可滚动不被裁。 */}
      <div className="relative flex flex-1 items-center justify-center px-5 pb-[max(2.5rem,env(safe-area-inset-bottom,0px))] pt-3">
      <div className="relative w-full max-w-[400px]">
        {topBanner}
        <div className="mb-7 flex flex-col items-center text-center">
          {/* 品牌一致性:与落地页同一个「从」字方块(共享 BrandMark),
              替换原紫色渐变 Sparkles —— 用户从落地页点「登录」进来不再像换了个产品。 */}
          <BrandMark className="mb-4 size-12 dark:ring-1 dark:ring-white/15" fontSize="text-2xl" />
          <h1 className="text-xl font-semibold tracking-tight text-fg">{titles[mode].h}</h1>
          <p className="mt-1.5 text-title text-muted">{titles[mode].sub}</p>
        </div>

        {/* ── 登录 ── */}
        {mode === "login" && (
          <form
            key={mode}
            onSubmit={(e) => {
              e.preventDefault();
              submitLogin();
            }}
            className="oc-surface-card animate-in flex flex-col gap-3 rounded-2xl p-6"
          >
            <label className="flex flex-col gap-1.5">
              <span className="text-body font-medium text-muted">邮箱</span>
              {/* 占位符给示例格式而不是复读标签(landing L-11,接 QA t-1038 移交);可及名由包裹 <label> 提供。 */}
              <Input
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                type="email"
                autoComplete="email"
                placeholder="name@example.com"
                className="rounded-xl max-sm:min-h-11"
              />
            </label>
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between">
                <span className="text-body font-medium text-muted">密码</span>
                {onRequestReset && (
                  <button
                    type="button"
                    onClick={() => go("forgot")}
                    className={cn("text-meta text-accent hover:underline", TOUCH_TEXT_BTN)}
                  >
                    忘记密码？
                  </button>
                )}
              </div>
              {/* 不再放「密码」占位符(L-11):可见标签 + aria-label 已给名,占位符只是复读。 */}
              <PasswordInput
                fieldLabel="密码"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                aria-label="密码"
                className="rounded-xl"
              />
            </div>

            {errBox}
            {shownErr && onRetrySession && (
              <Button type="button" variant="secondary" onClick={onRetrySession} className="w-full">
                重试恢复登录状态
              </Button>
            )}
            {noticeBox}
            {publicCfgFail}
            {turnstileFail}
            {turnstileGate}
            {turnstileWaitingHint}

            <Button
              type="submit"
              variant="primary"
              disabled={
                busyNow ||
                loginPending ||
                !email.trim() ||
                !password ||
                (bypassKnown && !turnstileReady)
              }
              className="oc-btn-primary-craft oc-spring-press oc-icon-nudge mt-1 w-full gap-2 rounded-xl text-title"
            >
              {busyNow ? (
                <><Spinner size={17} />正在登录…</>
              ) : loginPending ? (
                // 等公开配置就绪的那几百毫秒:按钮不能只剩一枚 spinner(读屏听到空按钮,视觉上也分不清在等什么)。
                <><Spinner size={17} />正在准备登录…</>
              ) : (
                <>登录<ArrowRight size={16} /></>
              )}
            </Button>

            {allowRegistration && onRegister && (
              <p className="mt-1 text-center text-body text-muted">
                还没有账号？
                <button type="button" onClick={() => go("register")} className={cn("ml-1 font-medium text-accent hover:underline", TOUCH_TEXT_BTN)}>
                  立即注册
                </button>
              </p>
            )}

            <p className="mt-1 text-center text-meta leading-5 text-faint">
              登录即代表你已阅读并同意<LegalLinks />
            </p>
            {runningInDesktop && !disableDesktopScreen && (
              <div className="border-t border-border/70 pt-3 text-center">
                <button type="button" data-testid="desktop-back-to-browser-login-btn" onClick={() => setDesktopEmailFormOpen(false)} className={cn("font-medium text-muted hover:text-fg hover:underline", TOUCH_TEXT_BTN)}>
                  返回浏览器授权登录
                </button>
              </div>
            )}
          </form>
        )}

        {/* ── 注册 ── */}
        {mode === "register" && (
          <form
            key={mode}
            onSubmit={(e) => {
              e.preventDefault();
              void submitRegister();
            }}
            className="oc-surface-card animate-in flex flex-col gap-3 rounded-2xl p-6"
          >
            <label className="flex flex-col gap-1.5">
              <span className="text-body font-medium text-muted">邮箱</span>
              <Input
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                type="email"
                autoComplete="email"
                placeholder="name@example.com"
                className="rounded-xl max-sm:min-h-11"
              />
            </label>
            <label className="flex flex-col gap-1.5">
              <span className="text-body font-medium text-muted">昵称（可选）</span>
              <Input
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value.slice(0, 32))}
                type="text"
                autoComplete="nickname"
                placeholder="怎么称呼你"
                maxLength={32}
                className="rounded-xl"
              />
            </label>
            {/* 密码字段用 div + htmlFor 而非包裹式 <label>:内含「显示密码」按钮,包裹式 label 会把点击按钮转发成聚焦输入框。 */}
            <div className="flex flex-col gap-1.5">
              <label htmlFor="register-password" className="text-body font-medium text-muted">
                密码
              </label>
              <PasswordInput
                id="register-password"
                fieldLabel="密码"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="new-password"
                placeholder={`至少 ${MIN_PW} 位`}
                className="rounded-xl"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="register-confirm-password" className="text-body font-medium text-muted">
                确认密码
              </label>
              <PasswordInput
                id="register-confirm-password"
                fieldLabel="确认密码"
                value={confirmPw}
                onChange={(e) => setConfirmPw(e.target.value)}
                autoComplete="new-password"
                placeholder="再输一次密码"
                className="rounded-xl"
              />
              {confirmPw.length > 0 && (
                <PasswordMatchHint
                  testId="register-password-match"
                  password={password}
                  confirmPassword={confirmPw}
                />
              )}
            </div>

            {/* 同意条款:触屏下 checkbox 放大到 20px、整行撑到 44px(a11y-B landing#2);桌面 12px 原样。 */}
            <label className="flex items-start gap-2 text-meta leading-5 text-muted [@media(hover:none)]:min-h-11 [@media(hover:none)]:items-center">
              <input
                type="checkbox"
                checked={agreeTerms}
                onChange={(e) => setAgreeTerms(e.target.checked)}
                className="mt-0.5 accent-accent [@media(hover:none)]:mt-0 [@media(hover:none)]:size-5"
              />
              <span>
                我已阅读并同意<LegalLinks />
              </span>
            </label>

            {errBox}
            {publicCfgFail}
            {turnstileFail}
            {turnstileGate}
            {turnstileWaitingHint}

            <Button
              type="submit"
              variant="primary"
              disabled={busyNow || !email.trim() || !password || !confirmPw || !turnstileReady}
              className="oc-btn-primary-craft oc-spring-press oc-icon-nudge mt-1 w-full gap-2 rounded-xl text-title"
            >
              {busyNow ? (
                <>
                  <Spinner size={17} />
                  正在创建…
                </>
              ) : (
                <>
                  创建账号
                  <ArrowRight size={16} />
                </>
              )}
            </Button>

            <p className="mt-1 text-center text-body text-muted">
              已有账号？
              <button type="button" onClick={() => go("login")} className={cn("ml-1 font-medium text-accent hover:underline", TOUCH_TEXT_BTN)}>
                去登录
              </button>
            </p>
          </form>
        )}

        {/* ── 邮箱验证 ── */}
        {mode === "verify" && (
          <VerifyEmailForm
            noticeBox={noticeBox}
            errBox={errBox}
            code={code}
            busyNow={busyNow}
            cooldown={cooldown}
            canResend={Boolean(onResendVerification)}
            onCodeChange={setCode}
            onSubmit={() => void submitVerify()}
            onResend={() => void resendCode()}
          />
        )}

        {/* ── 忘记密码（发重置邮件）── */}
        {mode === "forgot" && (
          <ForgotPasswordForm
            email={email}
            resetSent={resetSent}
            busyNow={busyNow}
            turnstileReady={turnstileReady}
            errBox={errBox}
            publicCfgFail={publicCfgFail}
            turnstileFail={turnstileFail}
            turnstileGate={turnstileGate}
            turnstileWaitingHint={turnstileWaitingHint}
            onEmailChange={setEmail}
            onSubmit={() => void submitForgot()}
            onBackToLogin={() => go("login")}
          />
        )}

        {/* ── 重置密码（邮件链接 token）── */}
        {mode === "reset" && (
          <form
            key={mode}
            onSubmit={(e) => {
              e.preventDefault();
              void submitReset();
            }}
            className="oc-surface-card animate-in flex flex-col gap-3 rounded-2xl p-6"
          >
            {!resetToken ? (
              <div className="flex flex-col items-center gap-3 py-3 text-center">
                <p className="text-title text-fg">重置链接无效或已过期，请从邮件重新打开。</p>
                <Button variant="secondary" onClick={() => go("forgot")} className="oc-spring-press rounded-xl">
                  重新申请重置
                </Button>
              </div>
            ) : (
              <>
                <div className="flex flex-col gap-1.5">
                  <label htmlFor="reset-password" className="text-body font-medium text-muted">
                    新密码
                  </label>
                  <PasswordInput
                    id="reset-password"
                    fieldLabel="新密码"
                    value={newPw}
                    onChange={(e) => setNewPw(e.target.value)}
                    autoComplete="new-password"
                    placeholder={`至少 ${MIN_PW} 位`}
                    className="rounded-xl"
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <label htmlFor="reset-confirm-password" className="text-body font-medium text-muted">
                    确认新密码
                  </label>
                  <PasswordInput
                    id="reset-confirm-password"
                    fieldLabel="确认新密码"
                    value={newPwConfirm}
                    onChange={(e) => setNewPwConfirm(e.target.value)}
                    autoComplete="new-password"
                    placeholder="再输一次新密码"
                    className="rounded-xl"
                  />
                  {newPwConfirm.length > 0 ? (
                    <PasswordMatchHint
                      testId="reset-password-match"
                      password={newPw}
                      confirmPassword={newPwConfirm}
                    />
                  ) : newPw.length > 0 && newPw.length < MIN_PW ? (
                    <p className="text-caption text-muted">新密码至少 {MIN_PW} 位</p>
                  ) : null}
                </div>

                {errBox}

                <Button
                  type="submit"
                  variant="primary"
                  disabled={busyNow || newPw.length < MIN_PW || !newPwConfirm}
                  className="oc-btn-primary-craft oc-spring-press oc-icon-nudge mt-1 w-full gap-2 rounded-xl text-title"
                >
                  {busyNow ? (
                    <>
                      <Spinner size={17} />
                      正在重置…
                    </>
                  ) : (
                    <>
                      重置密码
                      <ArrowRight size={16} />
                    </>
                  )}
                </Button>
              </>
            )}
          </form>
        )}

        {!runningInDesktop && !hideFooterPromo && (
          <>
            <p className="mt-4 text-center text-meta text-faint">多模型协作 · 长任务不中断 · 成果直接可用</p>
            <DesktopDownloadLink variant="auth-gate" className="mt-2.5" />
          </>
        )}
      </div>
      </div>
    </div>
  );
}

function PasswordMatchHint({
  testId,
  password,
  confirmPassword,
}: {
  testId: string;
  password: string;
  confirmPassword: string;
}) {
  return (
    <p
      data-testid={testId}
      className={cn(
        "flex items-center gap-1 text-caption",
        password !== confirmPassword
          ? "text-danger"
          : password.length >= MIN_PW
            ? "text-success"
            : "text-muted",
      )}
    >
      {password !== confirmPassword ? (
        "密码暂不一致"
      ) : password.length >= MIN_PW ? (
        <>
          <Check size={12} className="oc-check-pop shrink-0" />
          两次密码一致
        </>
      ) : (
        `密码一致，还需至少 ${MIN_PW} 位`
      )}
    </p>
  );
}

type VerifyEmailFormProps = {
  noticeBox: ReactNode;
  errBox: ReactNode;
  code: string;
  busyNow: boolean;
  cooldown: number;
  canResend: boolean;
  onCodeChange: (v: string) => void;
  onSubmit: () => void;
  onResend: () => void;
};

function VerifyEmailForm({
  noticeBox,
  errBox,
  code,
  busyNow,
  cooldown,
  canResend,
  onCodeChange,
  onSubmit,
  onResend,
}: VerifyEmailFormProps) {
  return (
    <form
      key="verify"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
      className="oc-surface-card animate-in flex flex-col gap-3 rounded-2xl p-6"
    >
      {noticeBox}
      <label className="flex flex-col gap-1.5">
        <span className="text-body font-medium text-muted">6 位验证码</span>
        <Input
          value={code}
          onChange={(e) => onCodeChange(e.target.value.replace(/\D/g, "").slice(0, 6))}
          inputMode="numeric"
          autoComplete="one-time-code"
          placeholder="输入 6 位验证码"
          // 0.4em 字距是给 6 位数字排版的,占位文案不能跟着被拉开成「请 输 入 …」。
          className="rounded-xl text-center text-lg tracking-[0.4em] placeholder:tracking-normal"
        />
      </label>

      {errBox}

      <Button
        type="submit"
        variant="primary"
        disabled={busyNow || !/^\d{6}$/.test(code.trim())}
        className="oc-btn-primary-craft oc-spring-press oc-icon-nudge mt-1 w-full gap-2 rounded-xl text-title"
      >
        {busyNow ? (
          <>
            <Spinner size={17} />
            正在验证…
          </>
        ) : (
          <>
            验证并继续
            <ArrowRight size={16} />
          </>
        )}
      </Button>

      {canResend && (
        <button
          type="button"
          onClick={onResend}
          disabled={cooldown > 0}
          className={cn("mt-1 text-center text-body text-accent hover:underline disabled:text-faint disabled:no-underline", TOUCH_TEXT_BTN)}
        >
          {cooldown > 0 ? `重新发送（${cooldown}s）` : "没收到？重新发送验证码"}
        </button>
      )}
    </form>
  );
}

type ForgotPasswordFormProps = {
  email: string;
  resetSent: boolean;
  busyNow: boolean;
  turnstileReady: boolean;
  errBox: ReactNode;
  publicCfgFail: ReactNode;
  turnstileFail: ReactNode;
  turnstileGate: ReactNode;
  turnstileWaitingHint: ReactNode;
  onEmailChange: (v: string) => void;
  onSubmit: () => void;
  onBackToLogin: () => void;
};

function ForgotPasswordForm({
  email,
  resetSent,
  busyNow,
  turnstileReady,
  errBox,
  publicCfgFail,
  turnstileFail,
  turnstileGate,
  turnstileWaitingHint,
  onEmailChange,
  onSubmit,
  onBackToLogin,
}: ForgotPasswordFormProps) {
  return (
    <form
      key="forgot"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
      className="oc-surface-card animate-in flex flex-col gap-3 rounded-2xl p-6"
    >
      {resetSent ? (
        <div className="flex flex-col items-center gap-3 py-3 text-center">
          <span className="flex size-12 items-center justify-center rounded-full bg-success-soft text-success">
            <MailCheck size={26} />
          </span>
          <p className="text-title text-fg">
            如果 <span className="font-medium">{email.trim()}</span> 已注册，重置链接已发出。
          </p>
          <p className="text-meta text-faint">请查收邮件（含垃圾箱），点击链接设置新密码。</p>
          <Button variant="secondary" onClick={onBackToLogin} className="oc-spring-press mt-1 rounded-xl">
            返回登录
          </Button>
        </div>
      ) : (
        <>
          <label className="flex flex-col gap-1.5">
            <span className="text-body font-medium text-muted">邮箱</span>
            <Input
              value={email}
              onChange={(e) => onEmailChange(e.target.value)}
              type="email"
              autoComplete="email"
              placeholder="注册邮箱"
              className="rounded-xl max-sm:min-h-11"
            />
          </label>

          {errBox}
          {publicCfgFail}
          {turnstileFail}
          {turnstileGate}
          {turnstileWaitingHint}

          <Button
            type="submit"
            variant="primary"
            disabled={busyNow || !email.trim() || !turnstileReady}
            className="oc-btn-primary-craft oc-spring-press oc-icon-nudge mt-1 w-full gap-2 rounded-xl text-title"
          >
            {busyNow ? (
              <>
                <Spinner size={17} />
                正在发送…
              </>
            ) : (
              <>
                发送重置链接
                <ArrowRight size={16} />
              </>
            )}
          </Button>

          <p className="mt-1 text-center text-body text-muted">
            想起来了？
            <button type="button" onClick={onBackToLogin} className={cn("ml-1 font-medium text-accent hover:underline", TOUCH_TEXT_BTN)}>
              返回登录
            </button>
          </p>
        </>
      )}
    </form>
  );
}
