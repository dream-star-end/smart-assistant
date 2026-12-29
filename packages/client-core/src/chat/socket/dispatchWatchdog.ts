/**
 * OCV5-1157: 出站消息 `persisting` / `awaiting_admission` 看门狗定时器管理。
 *
 * 解决移动端多标签/切后台后 IDB 事务挂起导致 `persisting` 永不释放、以及弱网半开/丢帧
 * 导致 `awaiting_admission` 永久停留在「发送中 / 正在发送… / 补发离线消息…(N)」的死锁。
 */
import {
  DISPATCH_ADMISSION_ACK_TIMEOUT_MS,
  DISPATCH_ADMISSION_PROBE_TIMEOUT_MS,
  DISPATCH_ADMISSION_SECOND_WAIT_MS,
  DISPATCH_PERSIST_TIMEOUT_MS,
  WS_CLOSE_CODE_STALLED,
} from "../pure";
import type { OfflineItem, SocketCtx } from "./types";

export function dispatchTimerKey(sessId: string, msgId: string): string {
  return `${sessId}\0${msgId}`;
}

function clearDispatchTimer(timers: Map<string, ReturnType<typeof setTimeout>>, key: string): void {
  const timer = timers.get(key);
  if (timer === undefined) return;
  clearTimeout(timer);
  timers.delete(key);
}

export function clearDispatchPersistTimer(ctx: SocketCtx, sessId: string, msgId: string): void {
  clearDispatchTimer(ctx.dispatchPersistTimers, dispatchTimerKey(sessId, msgId));
}

export function clearDispatchAdmissionTimer(ctx: SocketCtx, sessId: string, msgId: string): void {
  clearDispatchTimer(ctx.dispatchAdmissionTimers, dispatchTimerKey(sessId, msgId));
}

export function clearDispatchTimersForItem(ctx: SocketCtx, sessId: string, msgId: string): void {
  const key = dispatchTimerKey(sessId, msgId);
  clearDispatchTimer(ctx.dispatchPersistTimers, key);
  clearDispatchTimer(ctx.dispatchAdmissionTimers, key);
}

export function clearAllDispatchWatchdogTimers(ctx: SocketCtx): void {
  for (const timer of ctx.dispatchPersistTimers.values()) clearTimeout(timer);
  ctx.dispatchPersistTimers.clear();
  for (const timer of ctx.dispatchAdmissionTimers.values()) clearTimeout(timer);
  ctx.dispatchAdmissionTimers.clear();
}

export function armDispatchPersistWatchdog(
  ctx: SocketCtx,
  item: OfflineItem,
  epoch: number,
  onTimeout: (item: OfflineItem, epoch: number) => void,
): void {
  const key = dispatchTimerKey(item.sessId, item.msgId);
  clearDispatchTimer(ctx.dispatchPersistTimers, key);
  const timer = setTimeout(() => {
    if (ctx.dispatchPersistTimers.get(key) === timer) {
      ctx.dispatchPersistTimers.delete(key);
    }
    if (
      !ctx.offlineQueue.includes(item) ||
      item.state !== "persisting" ||
      item._persistEpoch !== epoch
    ) {
      return;
    }
    onTimeout(item, epoch);
  }, DISPATCH_PERSIST_TIMEOUT_MS);
  ctx.dispatchPersistTimers.set(key, timer);
}

export function armDispatchAdmissionWatchdog(ctx: SocketCtx, item: OfflineItem): void {
  const key = dispatchTimerKey(item.sessId, item.msgId);
  clearDispatchTimer(ctx.dispatchAdmissionTimers, key);
  const attempt = item._admissionWatchAttempt ?? 0;
  const waitMs =
    attempt === 0 ? DISPATCH_ADMISSION_ACK_TIMEOUT_MS : DISPATCH_ADMISSION_SECOND_WAIT_MS;
  const timer = setTimeout(() => {
    if (ctx.dispatchAdmissionTimers.get(key) === timer) {
      ctx.dispatchAdmissionTimers.delete(key);
    }
    if (!ctx.offlineQueue.includes(item) || item.state !== "awaiting_admission") return;
    const ws = ctx.ws;
    if (!ws || ws.readyState !== 1 || !ctx.relayReady) return;
    if (attempt >= 1) {
      try {
        ws.close(WS_CLOSE_CODE_STALLED, "admission ack timeout");
      } catch {
        // A concurrent disconnect already drives recovery; only flag a stuck transport.
        if (ctx.ws === ws && ws.readyState === 1) {
          console.warn("[socketCore] admission timeout: socket close failed");
        }
      }
      return;
    }
    item._admissionWatchAttempt = 1;
    ctx.probeWsAlive(ws, DISPATCH_ADMISSION_PROBE_TIMEOUT_MS, "admission");
    const followup = setTimeout(() => {
      if (ctx.dispatchAdmissionTimers.get(key) === followup) {
        ctx.dispatchAdmissionTimers.delete(key);
      }
      if (!ctx.offlineQueue.includes(item) || item.state !== "awaiting_admission") return;
      if (ctx.ws !== ws || ws.readyState !== 1 || !ctx.relayReady) return;
      if (!ctx.safeWsSend(JSON.stringify(item.payload))) return;
      void ctx.fetchSessionSnapshot(item.sessId);
      armDispatchAdmissionWatchdog(ctx, item);
    }, DISPATCH_ADMISSION_PROBE_TIMEOUT_MS + 50);
    ctx.dispatchAdmissionTimers.set(key, followup);
  }, waitMs);
  ctx.dispatchAdmissionTimers.set(key, timer);
}
