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
    scenario.render();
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

  function pause(reason = "cancelled") {
    revision++;
    scenario.interrupt(reason);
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
    pause(stopServer ? "cancelled" : "device_unavailable");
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
        pause("device_unavailable");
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
    if (!scenario.allow(command)) { render(); next(); return; }
    const {id, image} = frame;
    void run("input", async start => {
      const guard = await scenario.before(image);
      if (start !== revision || !control || frame?.id !== id || document.hidden) return;
      clearFrame();
      $("hint").textContent = "正在更新画面";
      const receipt = await api("input", {frame:id, ...command});
      if (receipt.ok !== true) throw Error("设备未确认操作。");
      if (start === revision && guard) scenario.record(command, guard);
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
  // All gestures originate in the live, explicitly controlled session. An imported
  // recipe is inert data; no commands, URLs, files or device IDs are accepted.
  const scenario = (() => {
    const kinds = new Map([["tap",["x","y"]],["swipe",["x","y","x2","y2"]],["back",[]],["check",[]]]);
    const schema = "clarvy.local-plan/1";
    let plan, recording = false, imported = false, replay, result;
    const checks = () => $("steps").querySelectorAll("input");
    const approved = () => $("consentPlan").checked && [...checks()].every(c => c.checked);
    const foreground = () => !closed && preview && control && !document.hidden && document.hasFocus();
    const ready = () => foreground() && frame && !busy && !gesture;
    const complete = () => plan && !recording && !replay && plan.steps.at(-1)?.kind === "check";

    function message(text, error = false) {
      $("testMessage").textContent = text;
      $("testMessage").classList.toggle("error", error);
    }

    function draw() {
      $("stepCount").textContent = (plan?.steps.length || 0) + " / 10 步";
      $("recordPlan").disabled = !!plan || !ready();
      $("finishPlan").disabled = !recording || !plan?.steps.length || !ready();
      $("erasePlan").disabled = !plan || !!replay || !!busy || !!gesture;
      $("consentPlan").disabled = !complete() || !control || ![...checks()].every(c => c.checked);
      $("playPlan").disabled = !complete() || !ready() || !approved();
      $("haltPlan").hidden = !replay;
      $("testReport").disabled = !result || !!replay;
      $("savePlan").disabled = !complete();
      $("loadPlan").disabled = closed || !info || !!plan || !!busy || preview;
      $("loadPlan").textContent = preview ? "先停止预览再导入" : "导入用例";
      for (const box of checks()) box.disabled = !!replay || closed;
    }

    function revokeApproval() {
      $("consentPlan").checked = false;
      for (const c of checks()) c.checked = false;
    }

    function describe(step) {
      if (step.kind === "check") return "比对中间画面 · " + step.guard.slice(0, 10);
      if (step.kind === "back") return "返回";
      const start = "(" + step.x + ", " + step.y + ")";
      return step.kind === "tap" ? "点按 " + start : "滑动 " + start + " → (" + step.x2 + ", " + step.y2 + ")";
    }

    function list() {
      $("steps").replaceChildren();
      for (const step of plan?.steps || []) {
        const row = document.createElement("li");
        if (imported) {
          const label = document.createElement("label");
          const box = document.createElement("input");
          box.type = "checkbox";
          box.onchange = () => { $("consentPlan").checked = false; draw(); };
          label.append(box, describe(step));
          row.append(label);
        } else row.textContent = describe(step);
        $("steps").append(row);
      }
      revokeApproval();
      draw();
    }

    function safePoint({width, height}, x, y) {
      return Number.isInteger(x) && Number.isInteger(y) && x >= 0 && x < width &&
        y >= Math.floor(height / 10) && y < height - Math.floor(height / 10);
    }

    function validAction(p, s) {
      return s.kind === "back" || (safePoint(p, s.x, s.y) &&
        (s.kind === "tap" || (s.kind === "swipe" && safePoint(p, s.x2, s.y2))));
    }

    function exact(obj, names) {
      return obj && typeof obj === "object" && !Array.isArray(obj) &&
        Object.keys(obj).length === names.length && names.every(k => Object.hasOwn(obj, k));
    }

    function valid(p) {
      return exact(p, ["schema","app","target","width","height","steps"]) &&
        p.schema === schema && p.app === info.app && p.target === info.target &&
        [p.width, p.height].every(n => Number.isInteger(n) && n > 0 && n <= 8192) &&
        p.width * p.height <= 16777216 && Array.isArray(p.steps) && p.steps.length >= 2 &&
        p.steps.length <= 10 && p.steps.every((s,i) => kinds.has(s?.kind) &&
          exact(s, ["kind","guard",...kinds.get(s.kind)]) &&
          typeof s.guard === "string" && /^[a-f0-9]{64}$/.test(s.guard) &&
          (i === p.steps.length - 1 ? s.kind === "check" : validAction(p,s)));
    }

    async function signature(image) {
      const {width, height} = plan;
      if (image.naturalWidth !== width || image.naturalHeight !== height) throw Error("分辨率不一致。");
      const top = Math.floor(height / 10);
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height - 2 * top;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(image, 0, -top);
      const data = ctx.getImageData(0, 0, width, canvas.height).data;
      canvas.width = 0;
      const hash = await crypto.subtle.digest("SHA-256", data);
      return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, "0")).join("");
    }

    function reset() {
      recording = imported = false;
      plan = result = undefined;
      list();
    }

    function allow(command) {
      revokeApproval();
      if (!recording) return true;
      if (plan.steps.length < 9 && validAction(plan,command)) return true;
      message("本次未操作。最多 9 步手势，且须在画面中间 80% 高度内。", true);
      return false;
    }

    function record(command, guard) {
      if (!recording) return;
      plan.steps.push({...command, guard});
      message(command.kind === "check" ? "已记录检查点。请先手动恢复起点，再确认回放。" : "已录制动作。画面稳定后可结束并设检查点。");
      if (command.kind === "check") recording = false;
      list();
    }

    function settle(state, code, text) {
      const {executed} = replay;
      result = {schema:"clarvy.device-test/1", target:plan.target, state, steps:plan.steps.length,
        executed, failedStep:state === "passed" ? 0 : executed + 1, code};
      replay = undefined;
      message(text, state !== "passed");
      revokeApproval();
      draw();
    }

    function interrupt(code) {
      if (replay) settle("blocked", code, code === "cancelled" ? "已停止，已发送的手势无法撤销。" : "设备或画面中断，未完成测试。");
      if (recording) {
        reset();
        message("录制中断，未完成的步骤已清除。", true);
      }
      revokeApproval();
    }

    async function play(start) {
      const current = replay;
      const fresh = () => current === replay && start === revision && foreground();
      const ids = new Set([frame.id]);
      clearFrame();
      try {
        for (const step of plan.steps) {
          const pos = current.executed + 1;
          message("正在回放 " + pos + " / " + plan.steps.length + " · " + describe(step));
          await new Promise(resolve => setTimeout(resolve, 650));
          if (!fresh()) throw Error();
          await capture(start);
          if (!fresh() || !frame || ids.has(frame.id)) throw Error();
          const {id, image} = frame;
          ids.add(id);
          const guard = await signature(image);
          if (!fresh() || frame?.id !== id) throw Error();
          if (guard !== step.guard) {
            if (step.kind === "check") settle("failed", "visual_mismatch", "第 " + pos + " 步检查点不一致，请排查内容或动画变化。");
            else settle("blocked", "device_unavailable", "第 " + pos + " 步操作前画面不同，已拦截。请核对起点和版本。");
            return;
          }
          if (step.kind !== "check") {
            const body = {kind:step.kind, frame:id};
            for (const k of kinds.get(step.kind)) body[k] = step[k];
            clearFrame();
            const reply = await api("input", body);
            if (!fresh() || reply.ok !== true) throw Error();
          }
          current.executed++;
        }
        settle("passed", "ok", "回放通过 · 仅验证本次录制的步骤与画面。");
      } catch {
        if (current === replay) settle("blocked", "device_unavailable", "画面或设备无法确认，已停止。请在设备上核对结果。");
      } finally {
        if (start === revision) pause();
      }
    }

    function save(name, json) {
      const link = document.createElement("a");
      link.href = URL.createObjectURL(new Blob([JSON.stringify(json)], {type:"application/json"}));
      link.download = name + ".json";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1500);
    }

    $("recordPlan").onclick = () => {
      if (plan || !ready()) return;
      plan = {schema, app:info.app, target:info.target, width:frame.image.naturalWidth, height:frame.image.naturalHeight, steps:[]};
      recording = true;
      message("录制中。请勿进行敏感操作；动作将立即在设备上执行。");
      draw();
    };
    $("finishPlan").onclick = () => {
      if (!recording || !plan.steps.length || !ready()) return;
      void run("checkpoint", async start => {
        const guard = await signature(frame.image);
        if (start === revision && foreground()) record({kind:"check"}, guard);
      });
    };
    $("erasePlan").onclick = () => {
      if (busy || replay || gesture) return;
      reset();
      message("已清空本次用例。");
    };
    $("consentPlan").onchange = draw;
    $("playPlan").onclick = () => {
      if (!complete() || !ready() || !approved() || !valid(plan)) return;
      revokeApproval();
      result = undefined;
      replay = {executed:0};
      void run("replay", play);
    };
    $("haltPlan").onclick = () => { if (replay) pause(); };
    $("testReport").onclick = () => { if (result && !replay) save("device-test",result); };
    $("savePlan").onclick = () => { if (complete()) save("private-local-plan",plan); };
    $("loadPlan").onclick = () => $("planFile").click();
    $("planFile").onchange = () => {
      const file = $("planFile").files[0];
      $("planFile").value = "";
      if (!file || closed || !info || plan || busy || preview) return;
      void run("import", async start => {
        if (!file.size || file.size > 4096) throw Error("用例过大或为空。");
        let data;
        try { data = JSON.parse(await file.text()); } catch { throw Error("用例无法解析。"); }
        if (start !== revision) return;
        if (!valid(data)) throw Error("用例格式不符或目标应用、系统不一致。");
        plan = data;
        imported = true;
        message("仅导入本机用例，请逐条核对并恢复起点。");
        list();
      });
    };
    return {render:draw, interrupt, allow, record, before:image => recording ? signature(image) : null};
  })();

  if (key) void run("status", status);
  else finish("缺少本机授权，请使用终端显示的完整链接。");
})();
