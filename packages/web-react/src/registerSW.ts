/**
 * PWA Service Worker 注册。
 *
 * 仅在「生产构建 + 安全上下文 + 浏览器支持」三条件同时满足时注册：
 *  - `import.meta.env.PROD`：dev(`vite`)下不注册，避免 SW 缓存与 HMR 打架/钉住旧模块；
 *    `vite preview` 跑的是生产构建(PROD=true)故可本地冒烟。
 *  - `window.isSecureContext`：https 或 localhost(localhost 亦为安全上下文)。
 *  - `'serviceWorker' in navigator`：老浏览器优雅降级为普通网页。
 *
 * `updateViaCache:'none'`：sw.js 脚本本身永不吃 HTTP 缓存，配合 gateway 对 sw.js 的
 * no-cache，确保新 SW 能被及时发现(sw.js 内 skipWaiting+clientsClaim 即时接管)。
 * 注册失败静默吞掉——PWA 是渐进增强，失败即退回普通网页，不影响主流程。
 */
import { hasAuthHint } from "./lib/authHint";
import { isRunningInDesktopApp } from "./lib/desktopClientDetect";
import { parseSessionPath } from "./lib/sessionPath";

// window.load is earlier than the post-auth workspace import. On a first
// install, clients.claim() can otherwise intercept every one of its chunks
// with a cold CacheStorage lookup, response clone and write.
let workspaceSettled = false;
let releaseInstall: (() => void) | undefined;

export function workspaceImportSettled(): void {
  workspaceSettled = true;
  releaseInstall?.();
}

async function install(): Promise<void> {
  try {
    await navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" });
  } catch {
    /* 注册失败：降级为普通网页；不影响工作区加载或重试。 */
  }
}

function afterLoad(): void {
  if (workspaceSettled || navigator.serviceWorker.controller || !parseSessionPath(location.pathname)
      || !hasAuthHint({ failOpen: false })) {
    void install();
    return;
  }

  // A stale hint, account switch, failed refresh or hung chunk must not
  // prevent PWA installation. Release exactly once, in either order.
  if (releaseInstall) return;
  releaseInstall = () => {
    releaseInstall = undefined;
    window.clearTimeout(timer);
    void install();
  };
  const timer = window.setTimeout(releaseInstall, 4000);
}

export function registerServiceWorker(): void {
  if (typeof window === "undefined") return;
  if (isRunningInDesktopApp()) return;
  if (!import.meta.env.PROD) return;
  if (!("serviceWorker" in navigator)) return;
  if (!window.isSecureContext) return;
  if (document.readyState === "complete") afterLoad();
  else window.addEventListener("load", afterLoad, { once: true });
}
