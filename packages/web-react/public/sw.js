// 从简 (v5) Service Worker —— 手写、零依赖。
//
// ─────────────────────────────────────────────────────────────────────────────
// 策略（红线：v5 与 v3 同源共存于 Caddy 的 cookie/secret 闸之后）：
//   1. 导航请求(mode==='navigate')：**network-first**。永远先请求网络拿最新 index，
//      仅当 fetch 失败(离线)才回落缓存的 shell。→ 保证在线路由永远由服务端(Caddy 闸)
//      裁决，SW 绝不把某一侧(v3/v5)的 shell 钉死给另一侧。
//   2. /assets/*：**cache-first**。vite 产物是内容哈希文件名(immutable)，缓存即正确；
//      新发版 = 新哈希 = 新请求，老哈希留在缓存里对运行中的旧页面仍可用(降低发版抖动)。
//   3. /api/ 与 /ws 及任何**非 GET** 请求：**一律不拦截**(直接 return，不 respondWith)。
//      数据面 / 实时面 / 写操作永远走网络，SW 不介入。
//   4. 跨源请求不拦截(交给浏览器默认)。
//
// 与 v3 vanilla sw.js 共存安全性：两者导航都 network-first(在线路由永远正确)，
// 资产命名空间不相交(v5=/assets/*，v3=/modules/* + /vendor/*)，v5 资产哈希 immutable
// 可被任一 SW 安全 cache-first；谁后注册谁控 scope '/'，但因上述不变式，不会错服。
//
// 更新策略：注册侧 updateViaCache:'none'(sw.js 本身不吃 HTTP 缓存)；本文件 install
// skipWaiting + activate clientsClaim → 脚本变化即接管。仅缓存格式变更才 bump SW_VERSION，
// 避免升级时丢掉旧标签仍在用的哈希资产。
// ─────────────────────────────────────────────────────────────────────────────

const SW_VERSION = 'congjian-sw-v3';
const CACHE = SW_VERSION;
// 离线导航回落用的 app-shell 键。SPA 下所有导航路由都返回同一份 index，故统一存此键。
const OFFLINE_SHELL = '/index.html';

self.addEventListener('install', (event) => {
  self.skipWaiting();
  // 预缓存 shell：首次安装后即便立刻离线也能开壳(再由前端做在线态兜底)。
  event.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.add(new Request(OFFLINE_SHELL, { cache: 'reload' })))
      .catch(() => {}),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// 页面还没拿到 HTML 时，页内慢网提示和重连逻辑均无法运行。
// 只有确定为只读的工作台文档才允许补发一次；不重放带参数的回调或其它导航。
function isWorkspaceDocument(url) {
  return !url.search && (url.pathname === '/' || url.pathname === OFFLINE_SHELL ||
    /^\/s\/[A-Za-z0-9_-]{1,64}$/.test(url.pathname));
}

function within(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); }),
  ]).finally(() => clearTimeout(timer));
}

function isHtml(res) {
  return res.status === 200 && /^text\/html\b/i.test(res.headers.get('content-type') || '');
}

// fetch 在收到响应头时就兑现；此时 HTML 仍可能一个字节都没到。
// 在副本上等小型静态壳到齐，保留原响应的 URL、头和流。异常大页面不做全量缓冲。
async function readDocument(response) {
  const res = await response;
  if (!isHtml(res) || !res.body) return res;
  const reader = res.clone().body.getReader();
  for (let bytes = 0; bytes < 16384;) {
    const { value, done } = await reader.read();
    if (done) return res;
    bytes += value.byteLength;
  }
  reader.cancel().catch(() => {});
  return res;
}

async function fetchWorkspaceDocument(request) {
  // 首次 fetch 不传 init，保留浏览器原始的 navigate 模式及路由语义。
  const first = readDocument(fetch(request));
  const ready = await within(first, 4000);
  if (ready) return ready;
  if (request.signal?.aborted) throw new Error('navigation cancelled');

  // 旧连接可能既不返回也不报错。绕过 HTTP 缓存锁再试一次，同步保留慢但健康的首请求。
  // 只采纳先到的网络响应（含 4xx/5xx）；迟到结果不能覆盖离线壳。
  const retry = new AbortController();
  const cancel = () => retry.abort();
  request.signal?.addEventListener('abort', cancel, { once: true });
  let winner;
  try {
    const second = readDocument(fetch(request, { cache: 'no-store', signal: retry.signal }));
    winner = await within(Promise.any([first, second]), 8000);
    if (!winner) throw new Error('navigation timeout');
    return winner;
  } finally {
    request.signal?.removeEventListener('abort', cancel);
    first.then((res) => {
      if (res !== winner) return res.body?.cancel();
      cancel();
    }).catch(() => {});
    if (!winner) cancel();
  }
}

// 导航：network-first，失败(离线)回落缓存 shell。成功时顺手刷新缓存的 shell。
async function networkFirstNav(request, url) {
  try {
    const res = await (isWorkspaceDocument(url) ? fetchWorkspaceDocument(request) : fetch(request));
    // 只缓存正常 HTML shell（200）；把它存到统一 shell 键供离线回落。
    if (isHtml(res)) {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(OFFLINE_SHELL, copy)).catch(() => {});
    }
    return res;
  } catch {
    if (request.signal?.aborted) return Response.error();
    const cached = await within(caches.match(OFFLINE_SHELL), 1000).catch(() => null);
    if (cached && isHtml(cached)) return cached;
    return new Response('暂时无法连接，请刷新页面重试。', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }
}

// /assets/*：cache-first（内容哈希 immutable）。命中即返回；未命中拉网络并缓存。
async function cacheFirstAsset(request) {
  const cached = await caches.match(request);
  if (cached) return cached;
  const res = await fetch(request);
  if (res && res.status === 200) {
    const copy = res.clone();
    caches.open(CACHE).then((c) => c.put(request, copy)).catch(() => {});
  }
  return res;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return; // 非 GET(写操作)一律不拦

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // 跨源交给浏览器

  // 数据面 / 实时面永不拦截。
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws')) return;

  // 安装包和版本目录走原生下载，不能覆盖 /index.html 或在离线时返回应用外壳。
  if (url.pathname.startsWith('/desktop-downloads/')) return;

  // 管理后台(第二 Vite 入口 /admin.html)一律放行走纯网络,SW 绝不介入。
  //   为什么:networkFirstNav 成功时会把响应写进统一 OFFLINE_SHELL('/index.html')键、
  //   离线时又用该键回落 —— 用户端 SPA 与管理后台是**两份不同的 app-shell**,若都走
  //   这条路径,访问 /admin.html 会用 admin 壳覆盖用户端离线壳(交叉污染),离线回落也会
  //   把用户端壳错发给 admin。admin 是运维工具、无离线诉求,直接走网络最简单且正确。
  //   (在线态本就 network-first,不受影响;此处只是把 admin 从共享离线壳里彻底摘出。)
  if (url.pathname === '/admin.html') return;

  // 导航：network-first。
  if (req.mode === 'navigate') {
    event.respondWith(networkFirstNav(req, url));
    return;
  }

  // 哈希资产：cache-first。
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(cacheFirstAsset(req));
    return;
  }

  // 其余(图标 / manifest / 字体等)：不拦截，走浏览器默认(gateway 已给 no-cache + ETag)。
});
