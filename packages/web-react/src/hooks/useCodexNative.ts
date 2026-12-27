import type { CodexNativeAction } from "@openclaude/protocol";
import { useEffect, useMemo, useRef, useState } from "react";
import { useConfirm } from "../components/ui/ConfirmDialog";
import { codexNativeApi, type NativeViews } from "../lib/api/codexNativeApi";
import { ApiError } from "../lib/api/http";
import type { AuthSession } from "../lib/types";
import { useAuthAccessGeneration } from "./useAuthAccessGeneration";

function readError(error: unknown) {
  if (error instanceof ApiError && error.status === 403) return "当前账号没有访问权限。";
  return "部分内容暂时无法读取，请稍后重试。";
}

export function useNativeRead<V extends keyof NativeViews>(
  auth: AuthSession | null, view: V, revision: number, enabled: boolean, name?: string,
) {
  const epoch = auth?.snapshot().epoch;
  const scope = useMemo(() => ({ auth, epoch, view, enabled, name }), [auth, epoch, view, enabled, name]);
  const [state, setState] = useState<{
    scope: typeof scope; revision: number; data?: NativeViews[V]; error?: string;
  }>();
  useEffect(() => {
    const session = scope.auth;
    if (!session || !scope.enabled || session.snapshot().epoch !== scope.epoch) return;
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && session.snapshot().epoch === scope.epoch;
    codexNativeApi.read(session, controller.signal, scope.view, scope.name).then(
      (data) => { if (current()) setState({ scope, revision, data }); },
      (error) => { if (current()) setState({ scope, revision, error: readError(error) }); },
    );
    return () => controller.abort();
  }, [scope, revision]);

  // Retain only the same account's cards during a refresh, never an old review.
  const same = state?.scope === scope;
  const loading = enabled && (!same || state.revision !== revision);
  return {
    data: same && (!loading || view === "catalog") ? state.data : undefined,
    error: same && !loading ? state.error : undefined,
    loading,
  };
}

type Review = {
  action: CodexNativeAction;
  options?: Parameters<ReturnType<typeof useConfirm>[0]>[0];
};

export function useNativeChanges(auth: AuthSession | null) {
  const [confirm, confirmation] = useConfirm();
  const pending = useRef<AbortController | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [issue, setIssue] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const epoch = auth?.snapshot().epoch;
  const owner = useMemo(() => ({ auth, epoch }), [auth, epoch]);
  const [promptOwner, setPromptOwner] = useState<typeof owner | null>(null);
  const active = useRef<typeof owner | null>(owner);
  useEffect(() => {
    active.current = owner;
    setBusyKey(null);
    setIssue(null);
    return () => {
      active.current = null;
      pending.current?.abort();
      pending.current = null;
    };
  }, [owner]);

  const refresh = () => {
    setIssue(null);
    setRevision((n) => n + 1);
  };

  // Both + and detail pass the exact package reviewed by the owner. The
  // lock also covers the asynchronous detail lookup and the confirmation.
  const review = async (key: string, prepare: (signal: AbortSignal) => Promise<Review | null>) => {
    if (!auth || active.current !== owner || pending.current || auth.snapshot().epoch !== epoch) return;
    const controller = new AbortController();
    pending.current = controller;
    const current = () => pending.current === controller && auth.snapshot().epoch === epoch;
    let reconcile = false;
    setBusyKey(key);
    setIssue(null);
    try {
      const decision = await prepare(controller.signal);
      if (!current()) return;
      if (!decision) {
        setIssue("插件或启用状态已改变，请核对最新内容后再操作。");
        reconcile = true;
        return;
      }
      if (decision.options) {
        setPromptOwner(owner);
        if ((await confirm(decision.options)) !== true || !current()) return;
      }
      reconcile = true;
      const result = await codexNativeApi.apply(auth, controller.signal, decision.action);
      if (result.ok !== true) throw new Error("unconfirmed");
    } catch (error) {
      if (!current()) return;
      if (error instanceof ApiError && error.status === 409) {
        setIssue("目录或启用状态可能已改变，请核对最新内容后再操作。");
        reconcile = true;
      } else if (error instanceof ApiError && error.status === 403) {
        setIssue("当前账号或环境不允许此操作，请核对权限。");
      } else {
        setIssue(reconcile ? "未能确认变更结果，请刷新后核对实际状态。" : readError(error));
      }
    } finally {
      if (current()) {
        pending.current = null;
        setBusyKey(null);
        setPromptOwner(null);
        if (reconcile) setRevision((n) => n + 1);
      }
    }
  };
  const change = (action: CodexNativeAction, options?: Review["options"]) =>
    review(action.action === "skill" ? action.id : action.name, async () => ({ action, options }));
  return {
    change, review, busy: busyKey !== null, busyKey,
    confirmation: promptOwner === owner ? confirmation : null,
    issue, revision, refresh, clearIssue: () => setIssue(null),
  };
}

export function usePersonalCatalog(auth: AuthSession | null) {
  useAuthAccessGeneration(auth);
  const changes = useNativeChanges(auth);
  const access = useNativeRead(auth, "availability", 0, Boolean(auth?.snapshot().token));
  const allowed = access.data?.enabled === true;
  const { data, error, loading } = useNativeRead(auth, "catalog", changes.revision, allowed);
  return {
    catalog: data, error, loading, changes: { ...changes, busy: changes.busy || loading },
  };
}
