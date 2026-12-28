import { useCallback, useEffect, useState } from "react";
import { chatAppsApi, type ChatDelivery } from "../../lib/api/chatApps";
import { ApiError } from "../../lib/api/http";
import type { AuthSession } from "../../lib/types";
import { subscribeOpenInWorkbench } from "../../lib/workbenchOpen";
import { Button, Modal } from "../ui";
import { SignedFileCard, useSignedSrc } from "./media";

type State = "loading" | "expired" | "error" | ChatDelivery;

function DeliveryFile({ path, filename }: ChatDelivery["files"][number]) {
  const { url, settled, retry } = useSignedSrc(path);
  if (url) return <SignedFileCard src={path} filename={filename} />;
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

/** Deep-link lookup requires a logged-in owner. Downloads use the existing signed file controls. */
export default function ChatDeliveryDialog({ auth, id }: { auth: AuthSession; id: string }) {
  const [open, setOpen] = useState(true);
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState<State>("loading");
  const epoch = auth.snapshot().epoch;

  useEffect(() => {
    if (!open) return;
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
      setState(data);
      expiry = window.setTimeout(() => {
        if (current()) setState("expired");
      }, data.expiresInMs);
    }).catch((error: unknown) => {
      if (!current()) return;
      setState(error instanceof ApiError && error.status === 410 ? "expired" : "error");
    });
    return () => {
      controller.abort();
      window.clearTimeout(expiry);
    };
  }, [auth, epoch, id, open, retry]);

  const close = useCallback(() => {
    setOpen(false);
    const url = new URL(window.location.href);
    if (url.searchParams.get("delivery") !== id) return;
    url.searchParams.delete("delivery");
    window.history.replaceState(window.history.state, "", url.toString());
  }, [id]);

  useEffect(() => {
    if (!open || typeof state !== "object") return;
    return subscribeOpenInWorkbench(({ path }) => {
      if (auth.snapshot().epoch === epoch && state.files.some((file) => file.path === path)) close();
    });
  }, [open, state, auth, epoch, close]);

  return (
    <Modal
      open={open}
      onOpenChange={(next) => { if (!next) close(); }}
      title="聊天附件"
      size="md"
      footer={<Button variant="secondary" onClick={close}>关闭</Button>}
    >
      {state === "loading" && <p role="status" className="text-body text-muted">正在读取附件…</p>}
      {state === "expired" && (
        <p role="status" className="text-body text-muted">
          链接已过期或当前账号无权查看。请使用接收消息的账号登录，或回到原会话查看附件。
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
          <p className="mb-2 text-body text-muted">仅本人可查看。链接自发送起 15 分钟内有效。</p>
          <ul className="space-y-1">
            {state.files.map(({ path, filename }, index) => (
              <li key={path + ":" + index} className="min-w-0">
                <DeliveryFile path={path} filename={filename} />
              </li>
            ))}
          </ul>
        </>
      )}
    </Modal>
  );
}
