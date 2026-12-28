import { useCallback, useEffect, useRef, useState } from "react";
import type { DownloadState, SignedDownloadSlot } from "../../hooks/useSignedMedia";
import { chatAppsApi, type ChatDelivery } from "../../lib/api/chatApps";
import { ApiError } from "../../lib/api/http";
import { downloadPercent, formatBytes } from "../../lib/chat/download";
import type { AuthSession } from "../../lib/types";
import { subscribeOpenInWorkbench } from "../../lib/workbenchOpen";
import { Button, Modal } from "../ui";
import { SignedFileCard, useSignedSrc } from "./media";

type State = "loading" | "expired" | "error" | { files: ChatDelivery["files"]; until: number };
type Props = { auth: AuthSession; id: string; previewSheet?: boolean; onMinimize?: () => void; onDismiss?: () => void };

function DeliveryFile({ path, filename, slot }: ChatDelivery["files"][number] & { slot: SignedDownloadSlot }) {
  const { url, settled, retry } = useSignedSrc(path);
  if (url) return <SignedFileCard src={path} filename={filename} downloadSlot={slot} />;
  return (
    <div className="flex min-h-11 items-center gap-3 text-body">
      <span className="min-w-0 flex-1 truncate" title={filename}>{filename}</span>
      {settled ? (
        <Button variant="secondary" onClick={retry} aria-label={"重新加载 " + filename}>重新加载</Button>
      ) : (
        <span className="text-muted" role="status">准备中…</span>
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
            setStates((prev) => ({ ...prev, [index]: next }));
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
  return { slot, count: running.current.size, hasActive: () => running.current.size > 0 };
}

function clearLocator(id: string) {
  const url = new URL(window.location.href);
  if (url.searchParams.get("delivery") !== id) return;
  url.searchParams.delete("delivery");
  window.history.replaceState(window.history.state, "", url.toString());
}

/** Only a logged-in owner can open the list. Expiry closes admission, not active transfers. */
export default function ChatDeliveryDialog({ auth, id, previewSheet, onMinimize, onDismiss }: Props) {
  const [view, setView] = useState<"list" | "minimized" | "closed">("list");
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState<State>("loading");
  const [expired, setExpired] = useState(false);
  const [epoch] = useState(() => auth.snapshot().epoch);
  const invalidate = useCallback(() => setView("closed"), []);
  const transfers = useTransfers(auth, epoch, invalidate);
  const fromPreview = useRef(false);
  const sheetWasOpen = useRef(false);
  const closed = view === "closed";
  const open = view === "list";

  useEffect(() => {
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
      setState({ files: data.files, until: Date.now() + data.expiresInMs });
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
      if (auth.snapshot().epoch === epoch && state.files.some((file) => file.path === path)) {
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
    if (back && fromPreview.current && !closed && (!expired || transfers.count > 0)) {
      fromPreview.current = false;
      setView("list");
    }
  }, [previewSheet, open, closed, expired, transfers.count]);

  if (closed || auth.snapshot().epoch !== epoch) return null;
  if (!open) {
    if (expired && !transfers.count) return null;
    return (
      <Button
        variant="secondary"
        className="oc-surface-popover fixed bottom-[calc(6rem+env(safe-area-inset-bottom))] right-4 z-[var(--z-popover-inline)] min-h-11 rounded-full shadow-float"
        onClick={() => setView("list")}
      >
        返回附件清单{transfers.count > 0 && " · " + transfers.count + " 项下载中"}
      </Button>
    );
  }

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
          <Button onClick={() => setRetry((n) => n + 1)}>重试</Button>
        </div>
      )}
      {typeof state === "object" && (
        <>
          {!expired && <p className="mb-2 text-body text-muted">仅本人可查看。链接自发送起 15 分钟内有效。</p>}
          <ul className="space-y-1">
            {state.files.map(({ path, filename }, index) => {
              const slot = transfers.slot(index, state.until);
              if (expired) {
                if (slot.state.phase !== "downloading") return null;
                const percent = downloadPercent(slot.state.loaded, slot.state.total);
                return (
                  <li key={index} className="flex min-h-11 items-center gap-2 text-body">
                    <span className="min-w-0 flex-1 truncate">{filename}</span>
                    <span className="tabular-nums">{percent == null ? formatBytes(slot.state.loaded) : percent + "%"}</span>
                    <Button variant="secondary" onClick={slot.cancel}>取消下载</Button>
                  </li>
                );
              }
              return (
                <li key={path + ":" + index} className="min-w-0"
                  onClickCapture={(e) => {
                    if (Date.now() >= state.until && slot.state.phase !== "downloading") {
                      e.preventDefault();
                      e.stopPropagation();
                      setExpired(true);
                    }
                  }}>
                  <DeliveryFile path={path} filename={filename} slot={slot} />
                </li>
              );
            })}
          </ul>
        </>
      )}
    </Modal>
  );
}
