(() => {
  "use strict";
  let key = location.hash.slice(1);
  history.replaceState(null, "", location.pathname);
  const $ = id => document.getElementById(id);
  const screen = $("screen");
  let info, busy = "", preview = false, control = false, closed = false;
  let revision = 0, frame, gesture, refreshTimer, expiryTimer, countdown;
  let deadline = 0, lastShot = -Infinity, revoke = false, ending = false, attempted = false;

  function notify(message, error = false) {
    $("notice").textContent = message;
    $("notice").classList.toggle("error", error);
  }

  function render() {
    const ready = !closed && info?.online;
    const moving = !!gesture || !!busy;
    $("state").textContent = closed ? "已结束" : ready ? "已连接" : "未连接";
    $("state").classList.toggle("online", !!ready);
    $("mode").textContent = control ? "可操作" : preview ? "只读预览" : "未预览";
    $("preview").textContent = preview ? "停止预览" : "开始预览";
    $("control").textContent = control ? "关闭操作" : "允许操作";
    $("control").setAttribute("aria-pressed", String(control));
    $("preview").disabled = !preview && (!ready || moving);
    $("control").disabled = !control && (!ready || !frame || moving);
    $("back").disabled = !control || !frame || moving;
    $("end").disabled = closed;
    $("refresh").disabled = closed || moving || preview;
    $("launch").disabled = !ready || moving || preview;
    $("diag").disabled = !ready || moving;
    $("agree").disabled = !ready || preview || attempted || info.installed || !!busy;
    $("install").disabled = $("agree").disabled || !$("agree").checked;
    screen.classList.toggle("interactive", control && !!frame && !busy);
  }

  async function api(path, body = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), path === "install" ? 120000 : 15000);
    try {
      const response = await fetch("/api/" + path, {
        method:"POST", headers: {Authorization:"Bearer " + key, "Content-Type":"application/json"},
        body:JSON.stringify(body), cache:"no-store", credentials:"omit", redirect:"error",
        mode:"same-origin", signal:controller.signal, keepalive:path === "control" || path === "stop",
      });
      if (response.status === 401 || response.status === 403) {
        finish("授权失效，请从终端开启新会话。");
        throw Error();
      }
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(typeof data.error === "string" ? data.error : "请求失败，请检查设备状态。");
      }
      if (path === "frame") {
        const id = response.headers.get("X-Frame");
        const blob = await response.blob();
        if (!id || blob.type !== "image/png" || blob.size > 16 * 1024 ** 2) throw Error("画面无效。");
        return {id, blob};
      }
      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  }

  function clearFrame() {
    clearTimeout(expiryTimer);
    gesture = undefined;
    if (frame) {
      frame.image.remove();
      URL.revokeObjectURL(frame.image.src);
      frame = undefined;
    }
    $("blank").hidden = false;
  }

  function pause() {
    revision++;
    revoke ||= control || busy === "control";
    preview = control = false;
    clearTimeout(refreshTimer);
    clearFrame();
    $("hint").textContent = "预览已停止";
    $("agree").checked = false;
    render();
    next();
  }

  function finish(reason, stopServer = false) {
    if (closed) return;
    closed = true;
    ending = stopServer;
    if (!stopServer) key = "";
    clearInterval(countdown);
    pause();
    $("hint").textContent = "会话已结束";
    $("report").textContent = "诊断已停止。";
    notify(reason);
  }

  // All commands, including captures, are serialized. Never replay a gesture or install.
  function next() {
    clearTimeout(refreshTimer);
    if (busy || gesture) return;
    if (ending) {
      ending = false;
      key && api("stop").then(() => notify("会话已结束。"))
        .catch(() => notify("网页已停止，请在终端确认服务已关闭。", true))
        .finally(() => { key = ""; });
    } else if (closed) return;
    else if (revoke) {
      revoke = false;
      void run("revoke", () => api("control", {enabled:false}));
    } else if (preview) {
      const delay = Math.max(0, 520 - (performance.now() - lastShot));
      refreshTimer = setTimeout(() => {
        if (!preview || gesture || busy) return;
        void run("frame", capture);
      }, Math.max(delay, frame ? 520 : 0));
    }
  }

  async function run(name, action) {
    if (busy || gesture || closed) return;
    clearTimeout(refreshTimer);
    busy = name;
    const start = revision;
    render();
    try {
      await action(start);
    } catch (error) {
      if (closed || start !== revision) return;
      if (preview) pause();
      if (name === "status" && info) info.online = false;
      if (name === "revoke") {
        finish("无法确认关闭操作，已停止本页，请在终端停止服务。", true);
        return;
      }
      const ambiguous = name === "install" ? "请检查设备上的安装结果，不要重复安装。" : "请检查本机连接。";
      notify(error instanceof TypeError || error.name === "AbortError" ? ambiguous : error.message || ambiguous, true);
    } finally {
      busy = "";
      render();
      next();
    }
  }

  function clock() {
    const seconds = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    $("time").textContent = [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, "0")).join(":");
    if (!seconds) finish("本机会话已过期，请从终端重新连接。");
  }

  async function status(start) {
    const now = Date.now();
    const data = await api("status");
    if (start !== revision) return;
    if (!Number.isFinite(data.remaining) || !["android", "harmony"].includes(data.target)) throw Error("连接信息无效。");
    info = data;
    deadline = now + info.remaining * 1000;
    revoke ||= info.control;
    $("os").textContent = (info.target === "android" ? "Android" : "鸿蒙") + (info.mode === "wifi" ? " · 无线" : " · USB");
    $("device").textContent = info.device;
    $("app").textContent = info.app;
    $("hint").textContent = info.online ? "准备预览" : "设备未连接";
    $("agree").checked = false;
    $("installer").hidden = !info.artifact;
    if (info.artifact) {
      $("size").textContent = (info.artifact.bytes / 1024 ** 2).toFixed(2) + " MiB · SHA-256";
      $("digest").textContent = info.artifact.sha256;
      $("install").textContent = info.installed ? "本次已安装" : attempted ? "已发起过安装" : "确认安装";
    }
    notify(info.online ? "先确认包名和设备。预览默认只读。" : "请检查设备调试授权，再点检查连接。");
    clearInterval(countdown);
    countdown = setInterval(clock, 1000);
    clock();
  }

  async function capture(start) {
    lastShot = performance.now();
    const {id, blob} = await api("frame");
    if (start !== revision) return;
    const image = new Image();
    image.src = URL.createObjectURL(blob);
    image.alt = "目标应用当前画面";
    image.draggable = false;
    try {
      await image.decode();
      if (start !== revision || gesture || document.hidden) return;
      const first = !frame;
      clearFrame();
      frame = {id, image};
      $("blank").hidden = true;
      screen.append(image);
      if (first) notify(control ? "可点按、拖动或返回。" : "只读预览中。允许操作后才能控制设备。");
      expiryTimer = setTimeout(() => {
        pause();
        notify("画面超时，已停止预览。", true);
      }, 6000);
    } finally {
      if (frame?.image !== image) URL.revokeObjectURL(image.src);
    }
  }

  // Invert object-fit:contain. A press on a letterbox is never clamped onto the screen.
  function point(event) {
    const img = frame.image;
    const r = img.getBoundingClientRect();
    const w = img.naturalWidth, h = img.naturalHeight;
    const scale = Math.min(r.width / w, r.height / h);
    if (!scale) return;
    const x = Math.floor((event.clientX - r.left - (r.width - w * scale) / 2) / scale);
    const y = Math.floor((event.clientY - r.top - (r.height - h * scale) / 2) / scale);
    if (x >= 0 && x < w && y >= 0 && y < h) return {x, y};
  }

  function send(command) {
    if (!control || !frame || busy || gesture) return;
    const id = frame.id;
    clearFrame();
    $("hint").textContent = "正在更新画面";
    void run("input", async () => {
      await api("input", {frame:id, ...command});
      // Only re-arm gestures on a post-action frame, after transitions settle.
      lastShot = performance.now();
    });
  }
  screen.addEventListener("pointerdown", event => {
    if (!event.isPrimary || event.button !== 0 || !frame || !control || busy || gesture) return;
    const pos = point(event);
    if (!pos) return;
    event.preventDefault();
    screen.setPointerCapture(event.pointerId);
    clearTimeout(refreshTimer);
    gesture = {id:event.pointerId, pos, x:event.clientX, y:event.clientY};
    render();
  });
  function cancelGesture(event) {
    if (gesture?.id !== event.pointerId) return;
    gesture = undefined;
    render();
    next();
  }
  screen.addEventListener("pointercancel", cancelGesture);
  screen.addEventListener("lostpointercapture", cancelGesture);
  screen.addEventListener("pointermove", event => {
    if (gesture?.id === event.pointerId && !point(event)) cancelGesture(event);
  });
  screen.addEventListener("pointerup", event => {
    if (!gesture || gesture.id !== event.pointerId || !frame) return;
    const end = point(event);
    if (!end) return cancelGesture(event);
    const {pos, x, y} = gesture;
    gesture = undefined;
    if (Math.hypot(event.clientX - x, event.clientY - y) < 6) send({kind:"tap", ...pos});
    else send({kind:"swipe", ...pos, x2:end.x, y2:end.y});
  });
  $("back").onclick = () => send({kind:"back"});
  $("preview").onclick = () => {
    if (preview) {
      pause();
      notify("已停止预览。");
    } else {
      preview = true;
      $("agree").checked = false;
      notify("正在读取设备画面…");
      render();
      next();
    }
  };
  $("control").onclick = () => {
    if (control) {
      pause();
      notify("操作和预览已关闭。");
    } else void run("control", async start => {
      await api("control", {enabled:true});
      if (revision !== start) return;
      clearFrame();
      control = true;
      notify("可点按、拖动或返回。请勿操作敏感信息。");
    });
  };
  $("launch").onclick = () => run("launch", async start => {
    await api("launch");
    if (start === revision) notify("已发送启动命令。请确认应用在前台。");
  });
  $("refresh").onclick = () => run("status", status);
  $("agree").onchange = render;
  $("installer").ontoggle = () => { $("agree").checked = false; render(); };
  $("install").onclick = () => {
    if (attempted || !info.artifact || !$("installer").open || !$("agree").checked) return;
    attempted = true;
    $("agree").checked = false;
    notify("正在安装，若设备提示请在手机上确认。");
    void run("install", async start => {
      await api("install", {digest:info.artifact.sha256});
      if (start !== revision) return;
      info.installed = true;
      $("install").textContent = "本次已安装";
      notify("安装命令成功。启动应用后再验收。");
    });
  };
  $("diag").onclick = () => run("diagnostics", async start => {
    $("report").textContent = "正在读取…";
    const {counts} = await api("diagnostics");
    if (start !== revision) return;
    const labels = {crash:"崩溃", anr:"无响应", exception:"异常", fatal:"致命错误"};
    const lines = Object.keys(labels).filter(k => Number.isSafeInteger(counts[k]) && counts[k] >= 0)
      .map(k => labels[k] + " " + counts[k]);
    $("report").textContent = lines.length ? lines.join("　·　") : "未取得可用计数。";
  });
  $("end").onclick = () => finish("正在结束会话…", true);
  function hidden() {
    $("agree").checked = false;
    if (preview) {
      pause();
      notify("窗口失焦，已清屏。请手动重新开始预览。");
    }
  }
  window.addEventListener("blur", hidden);
  window.addEventListener("pagehide", hidden);
  document.addEventListener("visibilitychange", () => { if (document.hidden) hidden(); });
  if (key) void run("status", status);
  else finish("缺少本机授权，请使用终端显示的完整链接。");
})();
