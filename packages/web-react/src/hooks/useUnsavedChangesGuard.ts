import { useCallback, useEffect, useRef } from "react";
import type { ConfirmChoice, ConfirmOpts } from "../components/ui/ConfirmDialog";

export type UnsavedGuardOpts = {
  title?: string;
  body?: string;
  confirmText?: string;
  cancelText?: string;
};

/**
 * 浏览器级防误关/刷新守卫：存在未保存修改时在离开页面前触发原生确认。
 */
export function useBeforeUnloadGuard(dirty: boolean): void {
  useEffect(() => {
    if (!dirty || typeof window === "undefined") return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);
}

/**
 * 组件内未保存草稿关闭/切换拦截守卫：
 * - 无未保存改动时直接放行；
 * - 有未保存改动时先弹统一 ConfirmDialog，用户确认放弃才执行后续动作；
 * - 默认同步挂载 beforeunload 浏览器刷新守卫（可通过 enableBeforeUnload 关闭）。
 */
export function useUnsavedChangesGuard(
  dirty: boolean,
  confirm: (opts: ConfirmOpts) => Promise<ConfirmChoice>,
  opts?: UnsavedGuardOpts & { enableBeforeUnload?: boolean },
): (onProceed: () => void) => Promise<boolean> {
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;

  const optsRef = useRef(opts);
  optsRef.current = opts;

  useBeforeUnloadGuard(dirty && (opts?.enableBeforeUnload ?? true));

  return useCallback(
    async (onProceed: () => void): Promise<boolean> => {
      if (!dirtyRef.current) {
        onProceed();
        return true;
      }
      const cur = optsRef.current;
      const ok = await confirm({
        title: cur?.title ?? "放弃未保存的更改？",
        body: cur?.body ?? "当前内容尚未保存，离开后将丢失本次修改。",
        confirmText: cur?.confirmText ?? "放弃更改",
        cancelText: cur?.cancelText ?? "继续编辑",
        danger: true,
      });
      if (ok !== true) return false;
      onProceed();
      return true;
    },
    [confirm],
  );
}
