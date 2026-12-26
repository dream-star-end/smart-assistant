import type { CodexNativeAction } from "@openclaude/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { codexNativeApi, type NativeViews } from "../../lib/api/codexNativeApi";
import { ApiError } from "../../lib/api/http";
import type { AuthSession } from "../../lib/types";
import { useConfirm } from "../ui";

function readError(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 403) return "当前账号没有访问权限。";
    if (error.status === 404) return "当前环境暂不支持这项功能。";
    if (error.status === 503) return "Codex 运行环境尚未就绪，请稍后重试。";
  }
  return "暂时无法读取 Codex 状态，请刷新重试。";
}

// Result ownership covers both the auth object and its epoch. A switch of
// view/name must not briefly show the old actions while its read is pending.
export function useNativeRead<V extends keyof NativeViews>(
  auth: AuthSession,
  view: V,
  revision: number,
  enabled = true,
  name?: string,
) {
  const epoch = auth.snapshot().epoch;
  const owner = useMemo(
    () => ({ auth, epoch, view, revision, enabled, name }),
    [auth, epoch, view, revision, enabled, name],
  );
  const [state, setState] = useState<{ owner: typeof owner; data?: NativeViews[V]; error?: string }>();
  useEffect(() => {
    if (!owner.enabled) return;
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && owner.auth.snapshot().epoch === owner.epoch;
    if (current()) {
      codexNativeApi.read(owner.auth, controller.signal, owner.view, owner.name).then(
        (data) => { if (current()) setState({ owner, data }); },
        (error) => { if (current()) setState({ owner, error: readError(error) }); },
      );
    }
    return () => controller.abort();
  }, [owner]);
  return state?.owner === owner ? state : undefined;
}

export function useNativeChanges(auth: AuthSession) {
  const [confirm, confirmation] = useConfirm();
  const pending = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const epoch = auth.snapshot().epoch;
  // The entry unmounts this dialog on identity change.
  useEffect(() => () => {
    pending.current?.abort();
    pending.current = null;
  }, []);

  const refresh = () => {
    setIssue(null);
    setRevision((n) => n + 1);
  };

  const change = async (action: CodexNativeAction, options: Parameters<typeof confirm>[0]) => {
    if (pending.current || auth.snapshot().epoch !== epoch) return;
    const controller = new AbortController();
    pending.current = controller;
    const current = () => pending.current === controller && auth.snapshot().epoch === epoch;
    let submitted = false;
    setBusy(true);
    try {
      if ((await confirm(options)) !== true || !current()) return;
      setIssue(null);
      submitted = true;
      const result = await codexNativeApi.apply(auth, controller.signal, action);
      if (result.ok !== true) throw new Error("unconfirmed");
    } catch (error) {
      if (!current()) return;
      if (error instanceof ApiError && error.status === 409) {
        setIssue("目录或启用状态可能已改变，请核对最新内容后再操作。");
      } else if (error instanceof ApiError && error.status === 403) {
        setIssue("当前账号或环境不允许此操作，请核对权限。");
      } else {
        setIssue("未能确认变更结果，请刷新后核对实际状态。");
      }
    } finally {
      if (current()) {
        pending.current = null;
        setBusy(false);
        // Always reconcile with the server. Never infer success from the click.
        if (submitted) setRevision((n) => n + 1);
      }
    }
  };
  return { change, busy, confirmation, issue, revision, refresh, clearIssue: () => setIssue(null) };
}
