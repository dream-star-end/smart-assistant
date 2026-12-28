import { useEffect, useRef, useState } from "react";
import { chatAppsApi, type ChatPlatform, type Step } from "../../lib/api/chatApps";
import { ApiError } from "../../lib/api/http";
import type { AuthSession } from "../../lib/types";

type Result = "expired" | "done" | ApiError;

/** One attempt per QR. Retry the status lookup, never create a replacement bot. */
export function useChatAppScan(
  auth: AuthSession,
  platform: ChatPlatform | undefined,
  scan: Step | undefined,
  isCurrent: () => boolean,
  finish: (result: Result) => void,
) {
  const retry = useRef<() => void>(() => {});
  const [notice, setNotice] = useState("");
  useEffect(() => {
    setNotice("");
    if (!scan || !platform) return;
    let timer: number | undefined;
    let expiry: number | undefined;
    let timeout: number | undefined;
    let request: AbortController | undefined;
    let failures = 0;
    let stopped = false;
    const active = () => !stopped && isCurrent();
    const delay = scan.interval || 2500;
    function done(result: Result) {
      if (!active()) return;
      stopped = true;
      finish(result);
    }
    const poll = async () => {
      if (!active() || request || document.visibilityState === "hidden") return;
      if (scan.expires && Date.now() >= scan.expires) return done("expired");
      window.clearTimeout(timer);
      request = new AbortController();
      timeout = window.setTimeout(() => request?.abort(), 20000);
      try {
        const result = await chatAppsApi.change(auth, platform, "poll", { id: scan.id }, request.signal);
        if (!active()) return;
        if (result.status !== "wait") return done(result.status === "expired" ? "expired" : "done");
        failures = 0;
        setNotice("");
        timer = window.setTimeout(poll, result.interval || delay);
      } catch (e) {
        if (!active()) return;
        if (e instanceof ApiError && e.status >= 400 && e.status < 500 && ![408, 429].includes(e.status)) {
          return done(e);
        }
        if (++failures <= 3) {
          setNotice("暂时无法查询授权状态，正在重试。无需重新扫码。");
          timer = window.setTimeout(poll, Math.min(15000, delay * 2 ** (failures - 1)));
        } else {
          setNotice("暂时无法查询授权状态。请检查网络后重新查询，无需重复扫码。");
        }
      } finally {
        window.clearTimeout(timeout);
        request = undefined;
      }
    };
    function resume() {
      window.clearTimeout(timer);
      if (document.visibilityState !== "hidden") void poll();
    }
    retry.current = () => { failures = 0; resume(); };
    timer = window.setTimeout(poll, delay);
    if (scan.expires) expiry = window.setTimeout(() => done("expired"), Math.max(0, scan.expires - Date.now()));
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("online", resume);
    return () => {
      stopped = true;
      request?.abort();
      window.clearTimeout(timeout);
      window.clearTimeout(timer);
      window.clearTimeout(expiry);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("online", resume);
    };
  }, [auth, platform, scan, isCurrent, finish]);
  return { notice, retry: () => retry.current() };
}
