import { AuthEpochStaleError, isLastRefreshMissingCookie } from '../lib/api/http';
import { advanceResolvedIdentityEpoch, attemptCurrent, captureIdentityAttempt, resolveIdentity, identityIsCurrent, revokeResolvedIdentity, type ResolvedIdentity } from '../lib/resolvedIdentity';
import { useAuthAccessGeneration } from './useAuthAccessGeneration';
import { useWorkspacePreparation } from './useWorkspacePreparation';
import { useCallback, useEffect, useRef, useState } from "react";
import { api, authErrorMessage, cancelAuthRefresh, isAuthRecoveryTransient } from "../lib/api";
import { publishAuthLogout, subscribeAuthLogout } from "../lib/authBroadcast";
import { createMemoryAuthSession } from "../lib/authSession";
import { clearAuthHint, hasAuthHint, setAuthHint, subscribeAuthHintSet } from "../lib/authHint";
import { reportClientFriction } from "../lib/clientFriction";
import type { AuthSession, User } from "../lib/types";
import { clearDraft, NEW_COMPOSER_DRAFT_KEY, purgeForeignComposerDrafts, teardownComposerDrafts } from "../lib/composerDraft";
import { useLaneGate } from "./useLaneGate";
import { clearAllBlogLocalDrafts, purgeForeignBlogLocalDrafts } from "../lib/blogDraftClear";

const AUTH_RECOVERY_BACKOFF_MS = [500, 1_000, 2_000, 5_000, 10_000] as const;

/** 已登录的页面被服务端判失效（refresh 明确 invalid，不是主动登出）时给用户的一句话（OCV5-636）。 */
export const SESSION_EXPIRED_MESSAGE = "登录已过期，请重新登录";
/** 启动续期两轮都撞 REFRESH_RACE（本浏览器的 cookie 已被别处续期替换）时的一句话（OCV5-638）。 */
export const SESSION_SUPERSEDED_MESSAGE = "登录状态已在其他页面更新，本页没能接上，请重新登录";

/** 检测桌面壳 Native OAuth 接力标记 `native_login=1`（URL 零秘密，仅触发首屏静默续期）。 */
export function hasNativeLoginParam(search?: string): boolean {
  const raw =
    typeof search === "string"
      ? search
      : typeof window !== "undefined"
        ? window.location.search
        : "";
  return new URLSearchParams(raw).get("native_login") === "1";
}

/** 剥除地址栏中的 `native_login` 参数，保留其余 query 与 hash，保持地址栏干净。 */
export function stripNativeLoginParam(): boolean {
  if (typeof window === "undefined") return false;
  const params = new URLSearchParams(window.location.search);
  if (!params.has("native_login")) return false;
  params.delete("native_login");
  const nextSearch = params.toString();
  const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}${window.location.hash}`;
  window.history.replaceState(window.history.state, "", nextUrl);
  return true;
}

function waitForRecovery(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("aborted", "AbortError"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 鉴权状态机（从 App.tsx 整体收口，语义逐条保留）：
 * - access token 仅存 AuthSession 内存态（token + epoch 是唯一权威源），刷新即丢；refresh token 在 HttpOnly
 *   cookie 里 —— 启动先做一次静默续期（booting 态），成功直接恢复工作区，失败才落首页/登录。
 *   商业产品每次 F5 都要密码+人机验证是致命流失点；IndexedDB「reload 不丢会话」的投入也靠
 *   这条腿才有意义。
 * - 只有 refresh 明确返回 INVALID_REFRESH / VALIDATION 才清鉴权；race、网络和 5xx 留在
 *   恢复态重试，绝不把服务抖动伪装成“退出登录”。
 * - chat 域收尾（清会话/消息/面板/IndexedDB wipe）**不在本 hook**：经 onClearAuth/onLogout
 *   回调注入 —— auth 域不反向依赖 chat 域。
 */
export type UseAuthOptions = {
  demo: boolean;
  /** 密码重置链接 token：存在时跳过启动静默续期（用户就是要走 reset 流程，不劫持进工作区）。 */
  resetToken?: string;
  /** 初始用户（demo 传 fixture；非 demo 传 null）。 */
  initialUser: User | null;
  /** auth 清空（静默刷新失败或主动登出）时的 chat 域收尾：清会话/消息/面板并回首页。 */
  onClearAuth: () => void;
  /** 登出独有的持久层收尾（清本 user 的 IndexedDB 命名空间等；仅非 demo 时调用）。 */
  onLogout?: () => void;
  /**
   * 本页原本已登录，或启动时本浏览器登录过但续期明确 invalid 时，在 onClearAuth 之后调用：
   * App 据此直接给登录表单 + SESSION_EXPIRED_MESSAGE，而不是静默落到营销首页。
   * 主动登出、其它 tab 的登出广播、从未登录过的匿名访客不触发。
   */
  onSessionExpired?: () => void;
  /** Hide private UI while retaining valid credentials for an explicit account switch. */
  onAccountSwitchPending?: () => void;
  /** 启动静默续期成功 → 进工作区（App 侧 setView("app")）。 */
  onBootAuthed?: () => void;
  /**
   * 登录成功后的 chat 域重置。不在此预载会话：登录后由 useChatSocket 从 IndexedDB 注水
   * （onHydrated）+ listSessions 合并 server canonical 列表填侧栏；selectSession 再按需拉取
   * 单会话历史。
   */
  onLoginSuccess?: () => void;
};

export type UseAuth = {
  /** 仅当已认证时暴露给业务逻辑；未认证时为 null。REST/WS 调用消费它。 */
  auth: AuthSession | null;
  /** AuthSession 的稳定引用（整个生命周期复用），异步回调里经它读最新 token。 */
  authRef: React.MutableRefObject<AuthSession>;
  authed: boolean;
  user: User | null;
  resolvedIdentity: ResolvedIdentity | null;
  pendingAccount: User | null;
  accountSwitchReady: boolean;
  acceptAccountSwitch: () => void;
  setUser: React.Dispatch<React.SetStateAction<User | null>>;
  authLoading: boolean;
  authError: string | null;
  authRecoveryAvailable: boolean;
  retryBoot: () => void;
  dismissAuthRecovery: () => void;
  /** 启动静默续期进行中（App 渲染极简 splash）。 */
  booting: boolean;
  /**
   * cohort 分批切流 lane 就绪（P3 RFC D1）。auth 流程完成 lane 决策（cookie 已下发）→ true，
   * 作为 useChatSocket 建立 WS 的前置之一（防首连落错 slot）。3s 兜底放行防死锁（见 useLaneGate）。
   */
  laneReady: boolean;
  /** 当前 cohort lane（`g<generation>.<slot>` 或 null；null=未分配/后端未部署 lane）。观测用。 */
  lane: string | null;
  clearAuth: () => void;
  login: (email: string, password: string, turnstileToken: string) => Promise<void>;
  register: (input: {
    email: string;
    password: string;
    displayName?: string;
    turnstileToken: string;
    /** 勾选同意的协议版本（lib/legal TERMS_VERSION），后端落 users 留证。 */
    termsVersion: string;
  }) => Promise<{ verifyEmailSent: boolean }>;
  verifyEmail: (email: string, code: string) => Promise<void>;
  resendVerification: (email: string) => Promise<{ emailSent: boolean }>;
  requestReset: (email: string, token: string) => Promise<void>;
  confirmReset: (token: string, newPassword: string) => Promise<void>;
  logout: () => void;
  refreshMe: () => Promise<void>;
};

export function useAuth(opts: UseAuthOptions): UseAuth {
  const { demo, resetToken } = opts;
  // 回调经 ref 镜像：App 每渲染可能传新闭包，这里始终读最新版本而不进 useCallback 依赖
  // （保持 clearAuth/login/logout 引用稳定；与 useChatSocket persistRef 同款模式）。
  const cbRef = useRef(opts);
  cbRef.current = opts;

  // access token + epoch 共同构成身份权威。epoch 在登录尝试/登出/失效时递增，所有异步
  // commit 都必须带起始 epoch，旧账号的晚到响应因此无法污染新身份。
  const expiredUiRef = useRef<() => void>(() => {});
  const [authed, setAuthed] = useState(false);
  const authedRef = useRef(authed);
  authedRef.current = authed;
  const [account, setAccount] = useState<{ user: User | null; identity: ResolvedIdentity | null }>({ user: opts.initialUser, identity: null });
  const user = account.user;
  const identityRef = useRef<ResolvedIdentity | null>(null);
  const lastVerifiedUid = useRef<string | null>(null);
  const [pendingAccount, setPendingAccount] = useState<{ user: User; identity: ResolvedIdentity; auth: AuthSession } | null>(null);
  const pendingAccountRef = useRef(pendingAccount);
  const userRef = useRef(user);
  userRef.current = user;
  // A display-only update keeps an existing current proof, never creates one.
  const setUser = useCallback<React.Dispatch<React.SetStateAction<User | null>>>((update) => {
    const nextUser = typeof update === 'function' ? update(userRef.current) : update;
    const previous = identityRef.current;
    const identity = nextUser && identityIsCurrent(previous, authRef.current, nextUser.id) ? previous : null;
    if (previous !== identity) revokeResolvedIdentity(previous);
    identityRef.current = identity;
    userRef.current = nextUser;
    setAccount({ user: nextUser, identity });
  }, []);
  const [authLoading, setAuthLoading] = useState(false);
  const authLoadingRef = useRef(authLoading);
  authLoadingRef.current = authLoading;
  const [authError, setAuthError] = useState<string | null>(null);
  const [authRecoveryAvailable, setAuthRecoveryAvailable] = useState(false);
  const bootstrapMeFriction = useRef<{ id: string; attempts: number } | null>(null);
  // demo/重置链接跳过静默续期（重置场景用户就是要走 reset 流程，不劫持进工作区）。
  // 从未登录过的浏览器（无 oc_auth_hint）默认跳过，但桌面壳 Native OAuth 接力（?native_login=1）
  // 已由主进程在隔离分区写入 oc_rt Cookie，需要立刻走一次静默续期并剥除地址栏参数。
  const [nativeLoginBoot] = useState(() => !demo && !resetToken && hasNativeLoginParam());
  const [booting, setBooting] = useState(
    () => !demo && !resetToken && (hasAuthHint() || hasNativeLoginParam()),
  );
  const bootingRef = useRef(booting);
  bootingRef.current = booting;
  useEffect(() => {
    if (nativeLoginBoot) stripNativeLoginParam();
  }, [nativeLoginBoot]);
  // cohort lane 决策信号（P3 RFC D1）：undefined=决策进行中；{lane}=已拿到 auth 响应
  // （lane 为 string 或 null——字段缺失=后端未部署=向后兼容仍算已决策）。login/boot 成功时置，
  // clearAuth 复位。laneReady 由 useLaneGate 据此 + authed + 3s 兜底派生。
  const [laneSignal, setLaneSignal] = useState<{ lane: string | null } | undefined>(undefined);

  // AuthSession 整个页面生命周期复用同一引用。expire 内部原子校验 + bump，保证并发
  // invalid 消费者只触发一次 UI teardown。
  const authRef = useRef<AuthSession>(createMemoryAuthSession(() => expiredUiRef.current()));

  const generation = useAuthAccessGeneration(authRef.current);
  const validationAlive = useRef(true);
  useEffect(() => {
    validationAlive.current = true;
    return () => { validationAlive.current = false; };
  }, []);
  const validation = useRef<{
    auth: AuthSession; epoch: number; generation: number; pending: boolean;
    identity?: ResolvedIdentity | null;
    promise: Promise<{ me: User; identity: ResolvedIdentity | null }>;
  } | null>(null);
  const commitVerifiedUser = useCallback((nextUser: User, nextIdentity: ResolvedIdentity | null) => {
    const session = authRef.current;
    if (nextIdentity && !identityIsCurrent(nextIdentity, session, nextUser.id)) return false;
    const previous = identityRef.current;
    const identity = nextIdentity && identityIsCurrent(previous, session, nextUser.id) ? previous : nextIdentity;
    if (previous !== identity) revokeResolvedIdentity(previous);
    identityRef.current = identity;
    if (identity) {
      // 刷新页面或桌面登录跳转后，内存里可能没有上一次登录的 UID。
      purgeForeignComposerDrafts(nextUser.id);
      purgeForeignBlogLocalDrafts(nextUser.id);
      lastVerifiedUid.current = nextUser.id;
    }
    pendingAccountRef.current = null;
    setPendingAccount(null);
    userRef.current = nextUser;
    setAccount({ user: nextUser, identity });
    return true;
  }, []);
  const resolvedIdentity = authed && user && identityIsCurrent(account.identity, authRef.current, user.id) ? account.identity : null;

  // 只改 React/chat 状态，不再 bump epoch；调用方必须先 beginIdentity，或来自 expire 的
  // 原子 bump。拆开可避免 invalid 路径重复递增。
  const clearAuthState = useCallback(({ preserveAccountDrafts = false }: { preserveAccountDrafts?: boolean } = {}) => {
    if (preserveAccountDrafts) {
      clearDraft(NEW_COMPOSER_DRAFT_KEY);
    } else {
      clearAllBlogLocalDrafts();
      teardownComposerDrafts();
    }
    lastVerifiedUid.current = null;
    pendingAccountRef.current = null;
    setPendingAccount(null);
    // 所有落到未登录态的路径（登出/多 tab 登出广播/refresh 明确失效）
    // 都经过这里：「登录过」标记一并作废，下次 boot 不再对已死的 cookie 发静默续期。
    clearAuthHint();
    bootstrapMeFriction.current = null;
    setAuthed(false);
    setUser(null);
    setAuthLoading(false);
    setAuthError(null);
    setAuthRecoveryAvailable(false);
    setBooting(false);
    setLaneSignal(undefined); // lane 决策复位：下次认证重新走 laneReady 闸
    cbRef.current.onClearAuth();
  }, [setUser]);
  // AuthSession.expire 的 UI 收尾。本页原本已登录 = 用户正在用时被踢（OCV5-636：体验官只看到
  // 营销首页、没有任何提示）→ 收尾后补一句失效提示并交给 App 打开登录表单。启动时已经告诉过用户
  // 「本页没能接上」（OCV5-638）、随后重试被服务端判失效，同样提示，不静默落到营销首页。
  const supersededSeenRef = useRef(false);
  // 启动续期开始时本浏览器已有「登录过」标记。续期明确失效就是用户眼里的登录过期，
  // 不能因为工作区还没画出来就当成匿名访客，静默丢回营销首页。
  const bootHadSessionRef = useRef(false);
  expiredUiRef.current = () => {
    const hadSession = authedRef.current || supersededSeenRef.current || bootHadSessionRef.current;
    supersededSeenRef.current = false;
    bootHadSessionRef.current = false;
    clearAuthState({ preserveAccountDrafts: true });
    if (!hadSession) return;
    setAuthError(SESSION_EXPIRED_MESSAGE);
    cbRef.current.onSessionExpired?.();
  };

  const commitMeUser = useCallback((me: User, identity: ResolvedIdentity | null) => {
    const session = authRef.current;
    if (identity && !identityIsCurrent(identity, session, me.id)) return false;
    // Commit a suspended workspace before offering the verified new account.
    // The token remains valid; auth=null stops the old WS without logging out.
    if (identity && lastVerifiedUid.current && lastVerifiedUid.current !== me.id) {
      revokeResolvedIdentity(identityRef.current);
      identityRef.current = null;
      setAccount(previous => ({ ...previous, identity: null }));
      const pending = { user: me, identity, auth: session };
      pendingAccountRef.current = pending;
      setPendingAccount(pending);
      setAuthed(false);
      setLaneSignal(undefined);
      setBooting(false);
      cbRef.current.onAccountSwitchPending?.();
      return false;
    }
    return commitVerifiedUser(me, identity);
  }, [commitVerifiedUser]);

  const clearAuth = useCallback(() => {
    authRef.current.beginIdentity();
    void cancelAuthRefresh(authRef.current);
    clearAuthState();
  }, [clearAuthState]);

  // 仅当已认证时把 session 暴露给业务逻辑；未认证时为 null。P3/P4 的 REST/WS 调用消费它。
  const auth = authed ? authRef.current : null;

  // cohort lane 就绪闸（P3 RFC D1）：已认证 + lane 决策达成（或 3s 兜底）才放行 WS 连接。
  const laneReady = useLaneGate(authed, laneSignal);
  useWorkspacePreparation(auth, !demo && laneReady, user?.id ?? null);
  const lane = laneSignal?.lane ?? null;

  const login = useCallback(
    async (email: string, password: string, turnstileToken: string) => {
      const session = authRef.current;
      const loginEpoch = session.beginIdentity();
      bootstrapMeFriction.current = null;
      // abort 同步发生；api.login 随后进入同 tab cookie-mutation FIFO，必在旧 refresh settle 后发出。
      void cancelAuthRefresh(session);
      setAuthLoading(true);
      setAuthError(null);
      setAuthRecoveryAvailable(false);
      try {
        // 服务端 /api/auth/login schema 必填 turnstile_token。turnstileToken 由 AuthGate 给出：
        // canary（turnstile_bypass:true）发占位 'bypass'（服务端接受任意串）；生产（bypass 关闭）
        // 为真实 Cloudflare Turnstile widget 的 onSuccess token。canary 登录行为不变。
        // 登录拿到内存态 accessToken + 用户信息；token 只写进 tokenRef（内存），绝不落地。
        // refresh token 由后端通过 HttpOnly cookie 下发（api.login credentials:'include'）。
        const res = await api.login(email, password, turnstileToken);
        if (session !== authRef.current || !session.commitToken(loginEpoch, res.accessToken)) return;
        const identity = resolveIdentity(captureIdentityAttempt(session, res.accessToken), res.user.id);
        if (!commitVerifiedUser(res.user, identity)) return;
        setAuthHint();
        setAuthed(true);
        // lane 决策达成（cookie 已随登录响应 Set-Cookie 下发）：解锁 WS 连接前置。
        setLaneSignal({ lane: res.lane ?? null });
        cbRef.current.onLoginSuccess?.();
      } catch (e) {
        if (session.snapshot().epoch === loginEpoch) {
          setAuthError(authErrorMessage(e, "登录失败，请稍后重试。"));
        }
      } finally {
        if (session.snapshot().epoch === loginEpoch) setAuthLoading(false);
      }
    },
    [commitVerifiedUser],
  );

  // 启动静默续期：只有明确 invalid 才落到未登录；race/网络/5xx 保持 splash 并恢复。
  // cleanup 只取消本消费者的 sleep/state commit，不 abort 可能被 REST/WS 共用的 refresh flight。
  useEffect(() => {
    if (!booting) return;
    bootHadSessionRef.current = hasAuthHint({ failOpen: false });
    const controller = new AbortController();
    const session = authRef.current;
    const bootEpoch = session.snapshot().epoch;
    void (async () => {
      let refreshAttempt = 0;
      let supersededFlights = 0;
      while (!controller.signal.aborted && session.snapshot().epoch === bootEpoch) {
        const outcome = await api.refresh(session, bootEpoch);
        if (controller.signal.aborted) return;
        if (outcome.kind === "stale") return;
        if (outcome.kind === "invalid") {
          if (!authedRef.current && !supersededSeenRef.current && isLastRefreshMissingCookie(session)) {
            bootHadSessionRef.current = false;
          }
          session.expire(bootEpoch);
          return;
        }
        if (outcome.kind === "transient") {
          // throttled = api 层限频早返(nextAllowedAt 未到,没发真实网络请求)——不是新的
          // 失败证据,不计入重试次数;补睡剩余限频窗后重进循环(届时必发真实请求,收敛)。
          // 背景:消费层 setTimeout 有亚毫秒早醒(libuv ms 取整),睡满 retryAfterMs 醒来仍可能
          // 差 <1ms 撞进限频分支;把它当失败会"只发一次网络就放弃恢复"(CI flake 同根因,
          // 生产语义同错:显示恢复失败前应真的试满 2 次网络)。
          if (outcome.throttled) {
            try {
              await waitForRecovery(Math.max(1, outcome.retryAfterMs), controller.signal);
            } catch {
              return;
            }
            continue;
          }
          const localBackoff = AUTH_RECOVERY_BACKOFF_MS[Math.min(refreshAttempt, AUTH_RECOVERY_BACKOFF_MS.length - 1)];
          refreshAttempt += 1;
          if (outcome.superseded) supersededFlights += 1;
          if (refreshAttempt >= 2) {
            // 两轮都是 REFRESH_RACE 阶梯耗尽（OCV5-638）：不是网络问题——本浏览器带的 cookie 已被别处
            // 续期换掉，新 cookie 没落地。以前照样说「请检查网络」，用户一再重试 / F5，撞到服务端宽限
            // 期满被判盗用后静默落到营销首页。改说实话、请用户重新登录；不结束会话、不清「登录过」
            // 标记：迟到的 keepalive 续期仍可能把新 cookie 写进来（Codex r1），「重试」/ F5 照样能接上。
            if (supersededFlights >= 2) supersededSeenRef.current = true;
            setAuthError(supersededFlights >= 2 ? SESSION_SUPERSEDED_MESSAGE : "登录状态恢复失败，请检查网络后重试");
            setAuthRecoveryAvailable(true);
            setBooting(false);
            return;
          }
          try {
            await waitForRecovery(Math.max(localBackoff, outcome.retryAfterMs), controller.signal);
          } catch {
            return;
          }
          continue;
        }

        let meAttempt = 0;
        while (!controller.signal.aborted && session.snapshot().epoch === bootEpoch) {
          let actualAttempt: ReturnType<typeof captureIdentityAttempt> | null = null;
          try {
            let identity: ResolvedIdentity | null = null;
            const me = await api.getMe(session, value => { identity = value; }, value => { actualAttempt = value; });
            if (controller.signal.aborted || session !== authRef.current || session.snapshot().epoch !== bootEpoch) return;
            if (identity && !identityIsCurrent(identity, session, me.id)) continue;
            const prior = bootstrapMeFriction.current;
            if (prior) {
              reportClientFriction({
                eventId: prior.id,
                surface: "auth",
                stage: "bootstrap_me",
                code: "BOOTSTRAP_ME_TRANSIENT",
                outcome: "recovered",
                attempts: Math.min(32, prior.attempts + 1),
              }, session.snapshot().token);
              bootstrapMeFriction.current = null;
            }
            setAuthRecoveryAvailable(false);
            if (!commitMeUser(me, identity)) return;
            setAuthed(true);
            setLaneSignal({ lane: me.lane ?? null });
            // 静默续期成功 = 本浏览器确实登录过（标记可能因旧版本/清理丢失，这里补写）。
            setAuthHint();
            cbRef.current.onBootAuthed?.();
            setBooting(false);
            return;
          } catch (error) {
            if (controller.signal.aborted || session !== authRef.current || session.snapshot().epoch !== bootEpoch) return;
            if (actualAttempt && !attemptCurrent(actualAttempt, session)) continue;
            if (!isAuthRecoveryTransient(error)) {
              setAuthError("账号信息暂未核验完成，请重试");
              setAuthRecoveryAvailable(true);
              setBooting(false);
              return;
            }
            const prior = bootstrapMeFriction.current;
            const attempts = Math.min(32, (prior?.attempts ?? 0) + 1);
            const id = reportClientFriction({
              eventId: prior?.id,
              surface: "auth",
              stage: "bootstrap_me",
              code: "BOOTSTRAP_ME_TRANSIENT",
              outcome: "failed",
              attempts,
            }, session.snapshot().token);
            bootstrapMeFriction.current = { id, attempts };
            const delayMs = AUTH_RECOVERY_BACKOFF_MS[Math.min(meAttempt, AUTH_RECOVERY_BACKOFF_MS.length - 1)];
            meAttempt += 1;
            if (meAttempt >= 2) {
              setAuthError("登录状态恢复失败，请检查网络后重试");
              setAuthRecoveryAvailable(true);
              setBooting(false);
              return;
            }
            try {
              await waitForRecovery(delayMs, controller.signal);
            } catch {
              return;
            }
          }
        }
      }
    })();
    return () => {
      controller.abort();
    };
  }, [booting, commitMeUser]);

  const retryBoot = useCallback(() => {
    setAuthError(null);
    setAuthRecoveryAvailable(false);
    setBooting(true);
  }, []);
  const dismissAuthRecovery = useCallback(() => {
    setAuthError(null);
    setAuthRecoveryAvailable(false);
  }, []);
  const accountSwitchReady = !!pendingAccount && pendingAccount.auth === authRef.current && identityIsCurrent(pendingAccount.identity, authRef.current, pendingAccount.user.id);
  const acceptAccountSwitch = useCallback(() => {
    if (!pendingAccount || pendingAccountRef.current !== pendingAccount || pendingAccount.auth !== authRef.current ||
      !identityIsCurrent(pendingAccount.identity, authRef.current, pendingAccount.user.id)) return;
    const identity = advanceResolvedIdentityEpoch(pendingAccount.identity, authRef.current);
    if (!commitVerifiedUser(pendingAccount.user, identity)) return;
    setAuthError(null);
    setAuthRecoveryAvailable(false);
    setAuthed(true);
    setLaneSignal({ lane: pendingAccount.user.lane ?? null });
    setAuthHint();
    cbRef.current.onLoginSuccess?.();
    cbRef.current.onBootAuthed?.();
  }, [pendingAccount, commitVerifiedUser]);

  // 其它同源 tab 主动登出：立即作废本 tab 的 epoch/token 和在飞 refresh，不等旧 access JWT
  // 自然过期；信号不携带任何 token。
  useEffect(() => {
    if (demo) return;
    return subscribeAuthLogout(() => {
      authRef.current.beginIdentity();
      void cancelAuthRefresh(authRef.current);
      clearAuthState();
    });
  }, [demo, clearAuthState]);

  // 其它同源 tab 登录 / 续期成功（OCV5-636）：refresh cookie 全浏览器共享，本 tab 若停在未登录态
  // （掉登录后留下的旧标签），直接重走启动静默续期回到工作区；成功/失败语义与 F5 完全一致。
  // 已登录、启动中、登录提交中、等待确认换号、重置密码链接都不打扰。
  useEffect(() => {
    if (demo || resetToken) return;
    return subscribeAuthHintSet(() => {
      if (authedRef.current || bootingRef.current || authLoadingRef.current || pendingAccountRef.current) return;
      setAuthError(null);
      setAuthRecoveryAvailable(false);
      setBooting(true);
    });
  }, [demo, resetToken]);

  // 注册 / 邮箱验证 / 找回密码：透传到 api（错误为带友好中文 message 的 ApiError，AuthGate 自捕展示）。
  const register = useCallback(
    (input: {
      email: string;
      password: string;
      displayName?: string;
      turnstileToken: string;
      termsVersion: string;
    }) =>
      api
        .register({
          email: input.email,
          password: input.password,
          displayName: input.displayName,
          turnstileToken: input.turnstileToken,
          termsVersion: input.termsVersion,
        })
        .then((r) => ({ verifyEmailSent: r.verifyEmailSent })),
    [],
  );
  const verifyEmail = useCallback(async (email: string, code: string) => {
    const session = authRef.current;
    const epoch = session.beginIdentity();
    bootstrapMeFriction.current = null;
    void cancelAuthRefresh(session);
    const res = await api.verifyEmail(email, code);
    if (session !== authRef.current || !session.commitToken(epoch, res.accessToken)) return;
    const identity = resolveIdentity(captureIdentityAttempt(session, res.accessToken), res.user.id);
    if (!commitVerifiedUser(res.user, identity)) return;
    setAuthed(true);
    setLaneSignal({ lane: res.lane ?? null });
    cbRef.current.onLoginSuccess?.();
  }, [commitVerifiedUser]);
  const resendVerification = useCallback(
    (email: string) =>
      api.resendVerification(email).then((r) => ({ emailSent: r.emailSent })),
    [],
  );
  const requestReset = useCallback(
    (email: string, token: string) => api.requestPasswordReset(email, token).then(() => undefined),
    [],
  );
  const confirmReset = useCallback(
    (token: string, newPassword: string) =>
      api.confirmPasswordReset(token, newPassword).then(() => undefined),
    [],
  );

  const logout = useCallback(() => {
    const session = authRef.current;
    session.beginIdentity();
    void cancelAuthRefresh(session);
    if (!demo) {
      publishAuthLogout();
      // api.logout 与旧 refresh 共用同 tab FIFO；UI 先退，server revoke/清 cookie 后台完成。
      void api.logout(session);
      cbRef.current.onLogout?.();
    }
    clearAuthState();
  }, [demo, clearAuthState]);

  // 刷新账户余额（GET /api/me）：充值到账 / 打开计费面板后调用，让顶栏 balance-pill
  // 与账户分区拿到权威 credits（字符串大数，原样存进 user）。失败静默；明确 invalid 才 expire。
  const refreshMe = useCallback(async () => {
    if (demo || !authed) return;
    const session = authRef.current;
    const expectedEpoch = session.snapshot().epoch;
    try {
      let identity: ResolvedIdentity | null = null;
      const me = await api.getMe(session, value => { identity = value; });
      if (session === authRef.current && session.snapshot().epoch === expectedEpoch) commitMeUser(me, identity);
    } catch {
      /* 刷新失败静默：余额停留在上次已知值，不打断当前操作 */
    }
  }, [demo, authed, commitMeUser]);

  // A same-epoch refresh has no userId. Business callbacks stay disabled until /me
  // verifies the exact new token; cleanup cancels only this consumer's commit.
  useEffect(() => {
    const session = auth;
    if (demo || booting || !authed || !session || !session.snapshot().token || identityIsCurrent(account.identity, session, user?.id)) return;
    const epoch = session.snapshot().epoch;
    let flight = validation.current;
    // Reuse an in-progress GET across its own 401 refresh. The whole task is
    // bounded; each actual make still proves the exact token it used.
    if (!flight || flight.auth !== session || flight.epoch !== epoch || (!flight.pending &&
        (flight.generation !== generation || (flight.identity && !identityIsCurrent(flight.identity, session))))) {
      let observedGeneration = generation;
      const current = () => validationAlive.current && session === authRef.current && session.snapshot().epoch === epoch;
      const verify = async () => {
        for (let attempt = 0; ; attempt++) {
          if (!current()) throw new AuthEpochStaleError();
          try {
            let identity: ResolvedIdentity | null = null;
            const me = await api.getMe(session, value => { identity = value; }, value => { observedGeneration = value.generation; });
            if (!current() || (identity && !identityIsCurrent(identity, session, me.id))) throw new AuthEpochStaleError();
            return { me, identity };
          } catch (error) {
            if (!current() || attempt >= 1 || (!isAuthRecoveryTransient(error) && !(error instanceof AuthEpochStaleError))) throw error;
            await new Promise<void>(resolve => setTimeout(resolve, AUTH_RECOVERY_BACKOFF_MS[attempt]));
          }
        }
      };
      const promise = verify().then(result => {
        selected.identity = result.identity;
        return result;
      }).finally(() => { selected.pending = false; selected.generation = observedGeneration; });
      const selected = { auth: session, epoch, generation, pending: true, promise, identity: undefined as ResolvedIdentity | null | undefined };
      validation.current = flight = selected;
    }
    let cancelled = false;
    void flight.promise.then(({ me, identity }) => {
      if (!cancelled && session === authRef.current && session.snapshot().epoch === epoch && identity && commitMeUser(me, identity)) {
        setAuthError(null);
        setAuthRecoveryAvailable(false);
      }
    }).catch(() => {
      if (!cancelled && session === authRef.current && session.snapshot().epoch === epoch) {
        setAuthError("登录状态暂未核验完成，请重试");
        setAuthRecoveryAvailable(true);
      }
    });
    return () => { cancelled = true; };
  }, [demo, booting, authed, auth, generation, account.identity, user?.id, commitMeUser]);

  return {
    auth,
    authRef,
    authed,
    user,
    resolvedIdentity,
    pendingAccount: pendingAccount?.user ?? null,
    accountSwitchReady,
    acceptAccountSwitch,
    setUser,
    authLoading,
    authError,
    authRecoveryAvailable,
    retryBoot,
    dismissAuthRecovery,
    booting,
    laneReady,
    lane,
    clearAuth,
    login,
    register,
    verifyEmail,
    resendVerification,
    requestReset,
    confirmReset,
    logout,
    refreshMe,
  };
}
