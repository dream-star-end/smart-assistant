import { useCallback, useEffect, useRef, useState } from "react";
import type { DownloadState, SignedDownloadSlot } from "../../hooks/useSignedMedia";
import { chatAppsApi, type ChatDelivery } from "../../lib/api/chatApps";
import { ApiError } from "../../lib/api/http";
import { downloadPercent, formatBytes } from "../../lib/chat/download";
import type { AuthSession } from "../../lib/types";
import { subscribeOpenInWorkbench } from "../../lib/workbenchOpen";
import { Button, Modal } from "../ui";
import { LazyBoundary } from "../ChunkErrorBoundary";
import { createRetryableLazy } from "../ui/retryableLazy";
import { SignedFileCard, useSignedSrc } from "./media";

const DeliveryPreview = createRetryableLazy(() => import("./ChatDeliveryPreview"));
type State = "loading" | "expired" | "error" | { files: ChatDelivery["files"]; until: number; expiresInMs: number; sessionPath?: string };
type Props = { auth: AuthSession; id: string; previewSheet?: boolean; onMinimize?: () => void; onDismiss?: () => void };

function formatExpiryWindow(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "24 小时";
  const hourMs = 60 * 60 * 1000;
  if (ms >= hourMs) return `${Math.ceil(ms / hourMs)} 小时`;
  return `${Math.max(1, Math.ceil(ms / 60_000))} 分钟`;
}

function DeliveryFile({ path, filename, slot }: ChatDelivery["files"][number] & { slot: SignedDownloadSlot }) {
  const { url, settled, retry } = useSignedSrc(path);
  if (url) return <SignedFileCard src={path} filename={filename} downloadSlot={slot} />;
  return (
    <div className="flex min-h-11 items-center gap-3 text-body">
      <span className="min-w-0 flex-1 truncate" title={filename}>{filename}</span>
      {settled ? (
        <Button variant="secondary" onClick={retry} aria-label={`重新加载 ${filename}`}>重新加载</Button>
      ) : (
        <output className="text-muted">准备中…</output>
      )}
    </div>
  );
}

// Progress and ownership live outside Radix's transient modal subtree. No
// filename, signed URL or delivery token goes into browser storage.
function useTransfers(auth: AuthSession, epoch: number, dismiss: () => void) {
  const running = useRef(new Map<number, AbortController>());
  const [states, setStates] = useState<Record<number, DownloadState>>({});
  useEffect(() => {
    const stop = () => {
      for (const controller of running.current.values()) controller.abort();
      running.current.clear();
    };
    const unsubscribe = auth.subscribeAccessGeneration?.(() => {
      if (auth.snapshot().epoch !== epoch) {
        stop();
        dismiss();
      }
    });
    return () => { unsubscribe?.(); stop(); };
  }, [auth, epoch, dismiss]);

  function slot(index: number, until: number): SignedDownloadSlot {
    const active = running.current;
    return {
      state: states[index] ?? { phase: "idle" },
      begin() {
        if (Date.now() >= until || auth.snapshot().epoch !== epoch || active.has(index)) return null;
        const controller = new AbortController();
        active.set(index, controller);
        return {
          controller,
          update(next) {
            if (active.get(index) !== controller || auth.snapshot().epoch !== epoch) return;
            if (next.phase !== "downloading") active.delete(index);
            const state = next.phase === "idle" ? { ...next, handed: true } : next;
            setStates((prev) => ({ ...prev, [index]: state }));
          },
        };
      },
      cancel() {
        active.get(index)?.abort();
        active.delete(index);
        setStates((prev) => ({ ...prev, [index]: { phase: "idle" } }));
      },
    };
  }
  const failed = Object.values(states).filter((s) => s.phase === "error").length;
  const handed = Object.values(states).filter((s) => s.phase === "idle" && s.handed).length;
  return { slot, count: running.current.size, failed, handed, hasActive: () => running.current.size > 0 };
}

function clearLocator(id: string) {
  const url = new URL(window.location.href);
  if (url.searchParams.get("delivery") !== id) return;
  url.searchParams.delete("delivery");
  window.history.replaceState(window.history.state, "", url.toString());
}

function useDelivery(auth: AuthSession, epoch: number, id: string, closed: boolean) {
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState<State>("loading");
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    void retry;
    if (closed || auth.snapshot().epoch !== epoch) return;
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && auth.snapshot().epoch === epoch;
    let expiry: number | undefined;
    setState("loading");
    void chatAppsApi.delivery(auth, id, controller.signal).then((data) => {
      if (!current()) return;
      if (!data.files?.length || !Number.isFinite(data.expiresInMs)) {
        setState("error");
        return;
      }
      if (data.expiresInMs <= 0) {
        setState("expired");
        return;
      }
      const sessionPath = data.sessionPath && /^\/s\/(?:im[0-9a-f]{28}|web-assistant-primary)$/.test(data.sessionPath) ? data.sessionPath : undefined;
      setState({ files: data.files, until: Date.now() + data.expiresInMs, expiresInMs: data.expiresInMs, sessionPath });
      expiry = window.setTimeout(() => {
        if (current()) setExpired(true);
      }, data.expiresInMs);
    }).catch((error: unknown) => {
      if (!current()) return;
      setState(error instanceof ApiError && error.status === 410 ? "expired" : "error");
    });
    return () => {
      controller.abort();
      window.clearTimeout(expiry);
    };
  }, [auth, epoch, id, closed, retry]);

  return { state, expired, setExpired, retry: () => setRetry((n) => n + 1) };
}

/** Only a logged-in owner can open the list. Expiry closes admission, not active transfers. */
export default function ChatDeliveryDialog({ auth, id, previewSheet, onMinimize, onDismiss }: Props) {
  const [view, setView] = useState<"list" | "minimized" | "closed">("list");
  const [preview, setPreview] = useState<number>();
  const [epoch] = useState(() => auth.snapshot().epoch);
  const invalidate = useCallback(() => setView("closed"), []);
  const transfers = useTransfers(auth, epoch, invalidate);
  const keepResults = transfers.count + transfers.failed + transfers.handed > 0;
  const fromPreview = useRef(false);
  const sheetWasOpen = useRef(false);
  const closed = view === "closed";
  const open = view === "list";

  const { state, expired, setExpired, retry } = useDelivery(auth, epoch, id, closed);
  const minimize = useCallback(() => {
    onMinimize?.();
    setView("minimized");
    clearLocator(id);
  }, [id, onMinimize]);

  function close() {
    if (transfers.hasActive()) return minimize();
    clearLocator(id);
    setView("closed");
    onDismiss?.();
  }

  useEffect(() => {
    if (!open || expired || typeof state !== "object") return;
    return subscribeOpenInWorkbench(({ path }) => {
      if (auth.snapshot().epoch === epoch && state.files.some((file) => !file.unavailable && file.path === path)) {
        fromPreview.current = true;
        minimize();
      }
    });
  }, [open, state, auth, epoch, minimize, expired]);

  // Narrow screens cover the list with a full-screen preview. Closing that
  // sheet returns to the same list; ordinary minimize must stay minimized.
  useEffect(() => {
    const back = sheetWasOpen.current && previewSheet === false;
    sheetWasOpen.current = !!previewSheet;
    if (open || closed || previewSheet === undefined) fromPreview.current = false;
    if (back && fromPreview.current && !closed && (!expired || keepResults)) {
      fromPreview.current = false;
      setView("list");
    }
  }, [previewSheet, open, closed, expired, keepResults]);

  if (closed || auth.snapshot().epoch !== epoch) return null;
  if (!open) {
    if (expired && !keepResults) return null;
    const summary = [
      "返回附件清单",
      transfers.count ? `${transfers.count} 项下载中` : "",
      transfers.failed ? `${transfers.failed} 项失败` : "",
      expired ? "链接已过期" : "",
    ].filter(Boolean).join(" · ");
    return (
      <Button
        variant="secondary"
        className="oc-surface-popover fixed bottom-[calc(6rem+env(safe-area-inset-bottom))] right-4 z-[var(--z-popover-inline)] h-auto min-h-11 max-w-[calc(100vw-2rem)] whitespace-normal rounded-2xl py-2 shadow-float"
        aria-live="polite"
        onClick={() => setView("list")}
      >
        {summary}
      </Button>
    );
  }

  if (!expired && typeof state === "object" && preview !== undefined && state.files[preview]) {
    const file = state.files[preview];
    const back = () => setPreview(undefined);
    return (
      <Modal
        open
        title={file.filename}
        onOpenChange={(next) => { if (!next) back(); }}
        size="xl"
        mobile="fullscreen"
        footer={<Button variant="secondary" onClick={back}>返回附件清单</Button>}
      >
        <LazyBoundary fallback={<output className="text-meta text-muted">正在读取原件…</output>}>
          <DeliveryPreview
            path={file.path}
            name={file.filename}
            auth={auth}
            slot={transfers.slot(preview, state.until)}
            back={back}
          />
        </LazyBoundary>
      </Modal>
    );
  }

  return (
    <DeliveryList
      state={state} expired={expired} transfers={transfers} close={close}
      retry={retry} setPreview={setPreview} setExpired={setExpired}
    />
  );
}

function DeliveryList({ state, expired, transfers, close, retry, setPreview, setExpired }: {
  state: State;
  expired: boolean;
  transfers: ReturnType<typeof useTransfers>;
  close: () => void;
  retry: () => void;
  setPreview: (index: number) => void;
  setExpired: (value: boolean) => void;
}) {
  return (
    <Modal
      open
      onOpenChange={(next) => { if (!next) close(); }}
      title="聊天附件"
      size="md"
      footer={<Button variant="secondary" onClick={close}>{transfers.count ? "收起，继续下载" : "关闭"}</Button>}
    >
      {state === "loading" && <p role="status" className="text-body text-muted">正在读取附件…</p>}
      {(state === "expired" || expired) && (
        <p role="status" className="text-body text-muted">
          {transfers.count
            ? "链接已过期，已开始的下载仍会继续。"
            : "链接已过期或当前账号无权查看。请使用接收消息的账号登录，或回到原会话查看附件。"}
        </p>
      )}
      {state === "error" && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p role="alert" className="text-body text-muted">暂时无法读取附件，请稍后重试。</p>
          <Button onClick={retry}>重试</Button>
        </div>
      )}
      {typeof state === "object" && (
        <>
          {!expired && (
            <p className="mb-2 text-body text-muted">
              {`仅本人可查看。链接约 ${formatExpiryWindow(state.expiresInMs)}内有效。`}
            </p>
          )}
          {(expired || transfers.failed > 0 || state.files.some((file) => file.unavailable)) && (
            <div className="my-2 text-meta leading-relaxed text-muted">
              如需重新领取，请在原聊天中发送“重发附件”，或到从简网页会话查看。
              {state.sessionPath && (
                <a className="inline-flex min-h-11 items-center text-accent underline" href={state.sessionPath} target="_blank" rel="noreferrer">回原会话</a>
              )}
            </div>
          )}
          <ul className="space-y-1 max-sm:[&_button]:min-h-11 max-sm:[&_button]:min-w-11 max-sm:[&_a]:min-h-11">
            {state.files.map(({ path, filename, unavailable }, index) => {
              const slot = transfers.slot(index, state.until);
              if (path.startsWith("/home/agent/.openclaude/.chat-delivery/")) {
                slot.preview = () => setPreview(index);
              }
              const key = `${path}:${index}`;
              const failure = slot.state.phase === "error" ? slot.state : undefined;
              const reason = unavailable ?? failure?.reason;
              if (expired ? failure : reason) {
                return (
                  <li key={key} className="min-h-11 break-words py-2 text-body">
                    <span>{filename}</span>
                    <output className="block text-meta text-warning">
                      {reason === "changed" ? "原件已变化，不会下载同名新文件。" :
                        reason === "missing" ? "原件暂时无法取回。" :
                        reason === "expired" ? "领取已过期，请重新领取。" : "下载失败，请重新领取。"}
                    </output>
                  </li>
                );
              }
              const handed = slot.state.phase === "idle" && slot.state.handed;
              if (expired && handed) return (
                <li key={key} className="min-h-11 break-words py-2 text-body">
                  {filename} · 已交给浏览器，请查看下载记录。
                </li>
              );
              if (expired) {
                if (slot.state.phase !== "downloading") return null;
                const percent = downloadPercent(slot.state.loaded, slot.state.total);
                return (
                  <li key={key} className="flex min-h-11 items-center gap-2 text-body">
                    <span className="min-w-0 flex-1 truncate">{filename}</span>
                    <span className="tabular-nums">{percent == null ? formatBytes(slot.state.loaded) : `${percent}%`}</span>
                    <Button variant="secondary" onClick={slot.cancel}>取消下载</Button>
                  </li>
                );
              }
              return (
                <li key={key} className="min-w-0"
                  onClickCapture={(e) => {
                    if (Date.now() >= state.until && slot.state.phase !== "downloading") {
                      e.preventDefault();
                      e.stopPropagation();
                      setExpired(true);
                    }
                  }}>
                  <DeliveryFile path={path} filename={filename} slot={slot} />
                  {handed && <output className="mb-2 block text-caption text-muted">已交给浏览器，请查看下载记录。</output>}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </Modal>
  );
}
