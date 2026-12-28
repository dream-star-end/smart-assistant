import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import {
  publishDesktopNotifyState,
  registerDesktopNotifyToggle,
} from "../lib/desktopNotifyPref";
import {
  type SessionNeedsYouKind,
  isSidebarSessionRunning,
  resolveSessionStatus,
} from "../lib/sessionStatus";
import type { AuthSession } from "../lib/types";

const TERMINAL_OUTCOMES = new Set([
  "completed",
  "interrupted",
  "crashed",
  "not_accepted",
  "executed_error",
]);

export function unreadSessionsStorageKey(userId: string | null): string {
  return `oc_v5_unread_sessions:${userId || "anon"}`;
}

export function unreadNotifyStorageKey(userId: string | null): string {
  return `oc_v5_unread_notify:${userId || "anon"}`;
}

export type UnreadSessionInput = {
  id: string;
  title: string;
  runState?: string;
  lastOutcome?: string | null;
  lastErrorCode?: string | null;
  unread?: boolean;
};

export type UnreadState = {
  unreadIds: Set<string>;
  markRead: (sessionId: string) => void;
  markAllRead: () => void;
  notifyPermission: NotificationPermission | "unsupported";
  notifyEnabled: boolean;
  setNotifyEnabled: (on: boolean) => Promise<void>;
};

type Snap = {
  running: boolean;
  sending: boolean;
  hasState: boolean;
  unreadSuccess: boolean;
  lastOutcome: string | null;
  lastErrorCode: string | null;
};

type EffectiveSessionState = Snap;

function notificationSupported(): boolean {
  return typeof Notification !== "undefined";
}

function readPermission(): NotificationPermission | "unsupported" {
  if (!notificationSupported()) return "unsupported";
  try {
    return Notification.permission;
  } catch {
    return "unsupported";
  }
}

function clearLegacyUnread(userId: string | null): void {
  try {
    localStorage.removeItem(unreadSessionsStorageKey(userId));
  } catch {
    /* private mode */
  }
}

function readNotifyEnabled(userId: string | null): boolean {
  try {
    return localStorage.getItem(unreadNotifyStorageKey(userId)) === "1";
  } catch {
    return false;
  }
}

function writeNotifyEnabled(userId: string | null, on: boolean): void {
  try {
    localStorage.setItem(unreadNotifyStorageKey(userId), on ? "1" : "0");
  } catch {
    /* private mode / quota */
  }
}

function isRunning(runState?: string): boolean {
  return runState === "running";
}

function terminalOutcome(value?: string | null): string | null {
  if (typeof value !== "string") return null;
  const v = value.trim().toLowerCase();
  return TERMINAL_OUTCOMES.has(v) ? v : null;
}

function becameTerminal(prev: Snap, curr: EffectiveSessionState): boolean {
  if (prev.running && !curr.running) return true;
  if (curr.running) return false;
  const next = terminalOutcome(curr.lastOutcome);
  if (!next || next === terminalOutcome(prev.lastOutcome)) return false;
  // IndexedDB 注水行不含服务端状态（runState 与 lastOutcome 均为 undefined）：
  // 首次从服务端 listSessions 补齐历史 lastOutcome 只是元数据注水，不是刚进入终态。
  if (!prev.hasState) return false;
  return true;
}

function notifyBody(session: UnreadSessionInput): string {
  const kind = resolveSessionStatus({
    running: isRunning(session.runState),
    lastOutcome: session.lastOutcome,
    lastErrorCode: session.lastErrorCode,
  });
  if (kind === "stopped") return "已停止";
  if (kind === "interrupted" || kind === "service_restart") return "已中断";
  if (kind === "error" || session.lastErrorCode) return "出错";
  return "已完成";
}

function fireNotification(
  session: UnreadSessionInput,
  onOpen?: (sessionId: string) => void,
  override?: { body: string; tag: string },
): void {
  if (!notificationSupported()) return;
  try {
    if (Notification.permission !== "granted") return;
    const n = new Notification(session.title || "会话", {
      body: override?.body ?? notifyBody(session),
      // 同一会话的多条通知折叠成一条，点开落点也只有一个。
      tag: override?.tag ?? `oc-session-${session.id}`,
    });
    // 点通知此前只 close()：通知没有落点（UUS-01）。现在聚焦窗口并把会话 id 交给上层打开。
    n.onclick = () => {
      try {
        window.focus();
      } catch {
        /* 某些嵌入环境不允许 */
      }
      onOpen?.(session.id);
      n.close();
    };
  } catch {
    /* 权限竞态 / 浏览器策略 */
  }
}

const TITLE_BADGE_PREFIX_RE = /^\[待拍板 \d+\]\s*/;

function stripTitleBadge(title: string): string {
  return title.replace(TITLE_BADGE_PREFIX_RE, "");
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) {
    if (!b.has(id)) return false;
  }
  return true;
}

function shouldMarkActiveRead(
  session: UnreadSessionInput | undefined,
  running = false,
): boolean {
  if (running) return false;
  if (!session) return true;
  // 还在跑就盖水位，terminal_at 会晚于 last_read_at，刷新后又绿。
  return !isRunning(session.runState);
}

/**
 * 侧栏未读：服务端 `unread` 为权威；本地 Set 只做乐观更新。
 * 打开已终态会话才 POST mark-read；running 等到本 tab 看到终态再盖。
 * 旧 localStorage 未读 key 只删除、不回填服务端。
 */
export function useUnreadSessions(args: {
  sessions: UnreadSessionInput[];
  activeId: string | null;
  userId: string | null;
  auth?: AuthSession | null;
  /** 本 tab 正在发送（chat.isSending），用于感知 <60s 多轮对话的运行/终态跃迁。 */
  isSending?: (sessionId: string) => boolean;
  /** 本 tab 最新终态（useLiveTerminals），与 isSending 同步避免双触发与通知体滞后。 */
  liveTerminal?: (
    sessionId: string,
  ) => { lastOutcome?: string | null; lastErrorCode?: string | null } | undefined;
  /** 用户点击系统通知：上层据此切到对应会话（App 接 selectSession）。不传则只聚焦窗口。 */
  onNotificationOpen?: (sessionId: string) => void;
  /** 会话是否处于待拍板状态（权限审批/提问/计划/选项卡）；用于上升沿桌面通知与 document.title 角标。 */
  sessionNeedsYou?: (sessionId: string) => SessionNeedsYouKind | null | undefined;
  /** 低频壳层元数据版本号，触发运行/终态与待拍板状态重算而不随流式文本 delta 抖动。 */
  metaVersion?: number;
}): UnreadState {
  const { sessions, activeId, userId, auth, sessionNeedsYou, metaVersion = 0 } = args;
  const onNotificationOpenRef = useRef(args.onNotificationOpen);
  onNotificationOpenRef.current = args.onNotificationOpen;
  const isSendingRef = useRef(args.isSending);
  isSendingRef.current = args.isSending;
  const liveTerminalRef = useRef(args.liveTerminal);
  liveTerminalRef.current = args.liveTerminal;

  const [unreadIds, setUnreadIds] = useState<Set<string>>(() => new Set());
  const [notifyPermission, setNotifyPermission] = useState<NotificationPermission | "unsupported">(
    readPermission,
  );
  const [notifyEnabled, setNotifyEnabledState] = useState(
    () => readPermission() === "granted" && readNotifyEnabled(userId),
  );

  const prevRef = useRef<Map<string, Snap> | null>(null);
  const prevNeedsYouRef = useRef<Map<string, SessionNeedsYouKind> | null>(null);
  const baseTitleRef = useRef<string | null>(null);
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const notifyEnabledRef = useRef(notifyEnabled);
  notifyEnabledRef.current = notifyEnabled;
  const userIdRef = useRef(userId);
  userIdRef.current = userId;
  const authRef = useRef(auth ?? null);
  authRef.current = auth ?? null;
  const optimisticReadRef = useRef(new Set<string>());
  const optimisticUnreadRef = useRef(new Set<string>());

  const rebuildUnread = useCallback(
    (list: UnreadSessionInput[], preserveOptimisticRead?: ReadonlySet<string>) => {
      const next = new Set<string>();
      for (const s of list) {
        if (optimisticReadRef.current.has(s.id)) continue;
        if (s.unread === true || optimisticUnreadRef.current.has(s.id)) next.add(s.id);
      }
      for (const id of optimisticUnreadRef.current) {
        if (!optimisticReadRef.current.has(id)) next.add(id);
      }
      for (const s of list) {
        if (s.unread === false && !preserveOptimisticRead?.has(s.id)) {
          optimisticReadRef.current.delete(s.id);
        }
      }
      setUnreadIds((cur) => (setsEqual(cur, next) ? cur : next));
    },
    [],
  );

  useEffect(() => {
    optimisticReadRef.current = new Set();
    optimisticUnreadRef.current = new Set();
    prevRef.current = null;
    prevNeedsYouRef.current = null;
    setUnreadIds((cur) => (cur.size === 0 ? cur : new Set()));
    clearLegacyUnread(userId);
    const perm = readPermission();
    setNotifyPermission(perm);
    setNotifyEnabledState(perm === "granted" && readNotifyEnabled(userId));
  }, [userId]);

  const markRead = useCallback((sessionId: string) => {
    // Streaming/session-list refreshes can re-run the sessions effect many times
    // before the server's unread=false projection comes back. One optimistic
    // barrier must correspond to at most one in-flight POST, otherwise a long
    // turn creates an unbounded /read request storm.
    if (optimisticReadRef.current.has(sessionId)) return;
    optimisticReadRef.current.add(sessionId);
    optimisticUnreadRef.current.delete(sessionId);
    setUnreadIds((cur) => {
      if (!cur.has(sessionId)) return cur;
      const next = new Set(cur);
      next.delete(sessionId);
      return next;
    });
    const a = authRef.current;
    if (!a) return;
    void api.markSessionRead(a, sessionId).catch(() => {
      optimisticReadRef.current.delete(sessionId);
      setUnreadIds((cur) => {
        if (cur.has(sessionId)) return cur;
        const next = new Set(cur);
        next.add(sessionId);
        return next;
      });
    });
  }, []);

  const markAllRead = useCallback(() => {
    setUnreadIds((cur) => {
      for (const id of cur) optimisticReadRef.current.add(id);
      optimisticUnreadRef.current.clear();
      if (cur.size === 0) return cur;
      return new Set<string>();
    });
    const a = authRef.current;
    if (!a) return;
    void api.markAllSessionsRead(a).catch(() => {
      /* 下次 list 刷新盖回 */
    });
  }, []);

  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;

  useEffect(() => {
    if (!activeId) return;
    const row = sessionsRef.current.find((s) => s.id === activeId);
    const running = row
      ? isSidebarSessionRunning(row, {
          isSending: isSendingRef.current,
          liveTerminal: liveTerminalRef.current,
        })
      : Boolean(isSendingRef.current?.(activeId));
    if (!shouldMarkActiveRead(row, running)) return;
    markRead(activeId);
  }, [activeId, markRead]);

  useEffect(() => {
    void metaVersion;
    const prev = prevRef.current;
    const nextSnap = new Map<string, Snap>();
    const effectiveMap = new Map<string, EffectiveSessionState>();
    for (const s of sessions) {
      const sending = Boolean(isSendingRef.current?.(s.id));
      const live = liveTerminalRef.current?.(s.id);
      const running = isSidebarSessionRunning(s, {
        isSending: isSendingRef.current,
        liveTerminal: liveTerminalRef.current,
      });
      // 终态和错误码必须来自同一轮；本轮明确的 null 不能回退到列表里上一轮的错误。
      const terminal = live ?? s;
      const lastOutcome = terminal.lastOutcome ?? null;
      const lastErrorCode = terminal.lastErrorCode ?? null;
      const hasState =
        s.runState !== undefined || s.lastOutcome !== undefined || sending || Boolean(live);
      const eff: EffectiveSessionState = {
        running,
        sending,
        hasState,
        // Keep the prior successful result while another round is running.
        // Server read receipts and the local read barrier both re-arm the alert.
        unreadSuccess: !optimisticReadRef.current.has(s.id) &&
          (s.unread ?? optimisticUnreadRef.current.has(s.id)) && !lastErrorCode &&
          (lastOutcome === "completed" || (!lastOutcome && prev?.get(s.id)?.unreadSuccess === true)),
        lastOutcome,
        lastErrorCode,
      };
      effectiveMap.set(s.id, eff);
      nextSnap.set(s.id, eff);
    }

    const preserveOptimisticRead = new Set<string>();
    if (prev) {
      const toMark: Array<{
        session: UnreadSessionInput;
        eff: EffectiveSessionState;
        localFinish: boolean;
      }> = [];
      for (const s of sessions) {
        const p = prev.get(s.id);
        const eff = effectiveMap.get(s.id)!;
        if (!p || !becameTerminal(p, eff)) continue;
        const localFinish = p.sending && !eff.sending;
        toMark.push({ session: s, eff, localFinish });
      }
      if (toMark.length > 0) {
        const toNotify: Array<{ session: UnreadSessionInput; eff: EffectiveSessionState }> = [];
        for (const { session: s, eff, localFinish } of toMark) {
          if (s.id === activeIdRef.current) {
            // 打开时若已 stamp 过，必须让终态后再 POST，否则水位早于 terminal_at。
            // 若服务端权威已确认 unread === false 且非本 tab 刚跑完的回合，无需多余 POST。
            if (localFinish || s.unread !== false) {
              optimisticReadRef.current.delete(s.id);
              markRead(s.id);
              if (localFinish) preserveOptimisticRead.add(s.id);
            }
            continue;
          }
          // 服务端权威明确返回 unread === false（如刷新补齐历史元数据 / 他端已读），
          // 且非本 tab 刚刚跑完的回合：绝不用乐观未读盖回绿点，也不误弹通知。
          if (s.unread === false && !localFinish) continue;
          // 新终态盖掉旧的乐观已读屏障,否则 mark-read/mark-all 之后、
          // 首次 unread=false 刷新前的后台终态会被永久隐藏。
          const success = !eff.lastErrorCode && (!eff.lastOutcome || eff.lastOutcome === "completed");
          const repeated = success && prev.get(s.id)?.unreadSuccess && !optimisticReadRef.current.has(s.id);
          eff.unreadSuccess = success;
          optimisticReadRef.current.delete(s.id);
          optimisticUnreadRef.current.add(s.id);
          if (!repeated) toNotify.push({ session: s, eff });
        }
        for (const { session: s, eff } of toNotify) {
          const viewing =
            typeof document !== "undefined" && !document.hidden && s.id === activeIdRef.current;
          if (notifyEnabledRef.current && !viewing) {
            fireNotification(
              {
                ...s,
                runState: eff.running ? "running" : "idle",
                lastOutcome: eff.lastOutcome,
                lastErrorCode: eff.lastErrorCode,
              },
              (id) => onNotificationOpenRef.current?.(id),
            );
          }
        }
      }
    }

    const active = activeIdRef.current;
    if (active) {
      const row = sessions.find((s) => s.id === active);
      const activeRunning = row
        ? (effectiveMap.get(active)?.running ?? false)
        : Boolean(isSendingRef.current?.(active));
      if (row?.unread === true && shouldMarkActiveRead(row, activeRunning)) markRead(active);
    }

    rebuildUnread(sessions, preserveOptimisticRead);
    prevRef.current = nextSnap;
  }, [sessions, markRead, rebuildUnread, metaVersion]);

  const setNotifyEnabled = useCallback(async (on: boolean) => {
    if (!on) {
      setNotifyEnabledState(false);
      writeNotifyEnabled(userIdRef.current, false);
      setNotifyPermission(readPermission());
      return;
    }
    if (!notificationSupported()) {
      setNotifyPermission("unsupported");
      setNotifyEnabledState(false);
      writeNotifyEnabled(userIdRef.current, false);
      return;
    }
    let perm: NotificationPermission = Notification.permission;
    try {
      perm = await Notification.requestPermission();
    } catch {
      perm = Notification.permission;
    }
    setNotifyPermission(perm);
    const enabled = perm === "granted";
    setNotifyEnabledState(enabled);
    writeNotifyEnabled(userIdRef.current, enabled);
  }, []);

  // 将桌面通知开关与授权态桥接到 desktopNotifyPref，供 PreferencesTab / LiveActivityStrip 消费。
  useEffect(() => {
    publishDesktopNotifyState({ enabled: notifyEnabled, permission: notifyPermission });
  }, [notifyEnabled, notifyPermission]);

  useEffect(() => registerDesktopNotifyToggle(setNotifyEnabled), [setNotifyEnabled]);

  // 后台会话进入 needs_you（等待审批/回答）上升沿发系统通知，并同步维护 document.title 角标。
  useEffect(() => {
    if (!sessionNeedsYou) return;
    void metaVersion;
    const nextNeedsYou = new Map<string, SessionNeedsYouKind>();
    for (const s of sessions) {
      const kind = sessionNeedsYou(s.id);
      if (kind) nextNeedsYou.set(s.id, kind);
    }
    const prev = prevNeedsYouRef.current;
    if (prev) {
      for (const s of sessions) {
        const kind = nextNeedsYou.get(s.id);
        if (!kind || prev.get(s.id) === kind) continue;
        const viewing =
          typeof document !== "undefined" && !document.hidden && s.id === activeIdRef.current;
        if (notifyEnabledRef.current && !viewing) {
          fireNotification(s, (id) => onNotificationOpenRef.current?.(id), {
            body: kind === "approval" ? "等待你批准" : "等待你回答",
            tag: `oc-needs-you-${s.id}`,
          });
        }
      }
    }
    prevNeedsYouRef.current = nextNeedsYou;
    if (typeof document !== "undefined") {
      if (baseTitleRef.current === null) {
        baseTitleRef.current = stripTitleBadge(document.title || "");
      }
      const base = baseTitleRef.current;
      document.title = nextNeedsYou.size > 0
        ? `[待拍板 ${nextNeedsYou.size}]${base ? ` ${base}` : ""}`
        : base;
    }
  }, [sessions, sessionNeedsYou, metaVersion]);

  useEffect(
    () => () => {
      if (typeof document !== "undefined" && baseTitleRef.current !== null) {
        document.title = baseTitleRef.current;
      }
    },
    [],
  );

  return {
    unreadIds,
    markRead,
    markAllRead,
    notifyPermission,
    notifyEnabled,
    setNotifyEnabled,
  };
}
