"use strict";
(() => {
  const $ = id => document.getElementById(id);
  const screen = $("screen");
  const ctx = screen.getContext("2d", {alpha: false});
  const meta = document.querySelector("meta[name=cast-token]");
  const token = meta.content;
  meta.remove();
  const buttons = document.querySelectorAll(".keys button");
  const states = ["waiting", "live", "running", "passed", "failed", "closed"];
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  let epoch = 0, status = null, due = 0, paused = document.hidden, ended = false;
  let frame = 0, after = 0, received = 0, samples = [], drag = null;
  let manual = false, busy = false, started = false, stopping = false, revision = 0, consumed = 0;
  let planKey = "", runMessage = "", pendingFrame;
  let rtc=null;
  const video=$("video");
  const toggle=$("rtc");
  function clearStats(){
    $("linkStats").hidden=true;
    for (const id of ["ceiling","verified","sent","decoded"]) $(id).textContent="—";
  }
  function reportLink(s){
    if(!rtc?.count) return;
    $("linkStats").hidden=false;
    const {frames,distinct}=s.source||{};
    const detail=s.timing;
    const ms=value=>Number.isSafeInteger(value)&&value>=0&&value<=15000?value+" ms":"—";
    $("ceiling").textContent=Number.isInteger(s.fps) && s.fps>=4 && s.fps<=24 ? s.fps+" fps" : "单帧";
    $("verified").textContent=ms(detail?.verificationMs);
    $("sent").textContent=ms(detail?.toSenderMs);
    if(Number.isSafeInteger(frames)&&Number.isSafeInteger(distinct)&&distinct>=0&&distinct<=frames&&frames<=64){
      const rate="近 2 秒已核验 "+frames+" 帧，非重复 "+distinct+" 帧。";
      const hint=!frames?"等待模拟器提供可核验的画面。":
        distinct<=2?"静止画面会降帧；若应有动画，请检查模拟器绘制。":
        detail?.verificationMs>=300?"前台核验等待较长，请检查模拟器的负载。":
        detail?.toSenderMs>=400?"送帧有积压，可返回原图查看最新画面。":"";
      $("rtcNotice").textContent=rate+hint;
    }else{
      $("rtcNotice").textContent="视频仅用于观看。操作或检查像素前请返回原图。";
    }
    // getStats is advisory. Never let an unsupported or slow statistics
    // API block status, renew the video watchdog or change permissions.
    const run=rtc;
    if(run.measuring) return;
    run.measuring=true;
    void (async()=>{
      try{
        const stats=await run.pc.getStats();
        if(rtc!==run) return;
        const v=[...stats.values()].find(x=>x.type==="inbound-rtp" && x.kind==="video");
        const t=performance.now();
        const prev=run.sample;
        if(!Number.isSafeInteger(v?.framesDecoded)) throw Error();
        run.sample={n:v.framesDecoded,at:t};
        if(prev && v.framesDecoded>=prev.n && t-prev.at>200 && t-prev.at<4000){
          $("decoded").textContent=((v.framesDecoded-prev.n)*1000/(t-prev.at)).toFixed(1)+" fps";
        }else{
          $("decoded").textContent="—";
        }
      }catch{
        if(rtc===run) $("decoded").textContent="—";
      }finally{run.measuring=false;}
    })();
  }
  function stopVideo(message="") {
    if(!rtc)return;
    const old=rtc;
    rtc=null;
    clearInterval(old.timer);
    clearStats();
    after=0; // rejoin on the latest verified original, never replay the video backlog
    old.pc.close();
    if(video.srcObject)video.srcObject.getTracks().forEach(t=>t.stop());
    video.srcObject=null;
    video.hidden=true;
    toggle.textContent="WebRTC 观看";
    $("rtcNotice").textContent=message;
    void api("/rtc",{op:"close",peer:old.peer},8500).catch(()=>{});
    clearView("正在重新核验原图…");
  }
  async function startVideo(){
    if(rtc||ended||paused||busy||drag||stopping||!status?.rtc||!current())return;
    if(!window.RTCPeerConnection || !video.requestVideoFrameCallback){
      $("rtcNotice").textContent="当前浏览器不支持 WebRTC 画面核验，保留原图。";
      return;
    }
    const peer=Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,"0")).join("");
    const pc=new RTCPeerConnection({iceServers:[],bundlePolicy:"max-bundle"});
    const run=rtc={peer,pc,until:performance.now()+17500,count:0,paints:[],updated:0};
    clearView("建立 WebRTC 视频连接…");
    toggle.textContent="返回原图";
    $("rtcNotice").textContent="视频仅用于观看。操作或检查像素前请返回原图。";
    const fail=()=>{if(rtc===run)stopVideo("视频不可达或已中断，已返回原图。");};
    run.timer=setInterval(()=>{if(performance.now()>run.until)fail();},400);
    pc.onconnectionstatechange=()=>{
      if(["failed","disconnected","closed"].includes(pc.connectionState))fail();
    };
    pc.ontrack=ev=>{
      if(rtc!==run||ev.track.kind!=="video")return;
      video.srcObject=new MediaStream([ev.track]);
      ev.track.onended=fail;
      const onFrame=(now)=>{
        if(rtc!==run)return;
        if(pc.connectionState==="connected"&&video.videoWidth>0){
          run.until=now+6000;
          if(!run.count){
            run.start=now;
            video.hidden=false;
            $("mask").hidden=true;
            $("state").textContent="WebRTC 视频";
            $("state").classList.add("ready");
            $("stats").textContent="正在测量实显帧率…";
            $("frame").textContent="视频帧 1";
          }
          run.count++;
          run.paints.push(now);
        }
        video.requestVideoFrameCallback(onFrame);
      };
      video.requestVideoFrameCallback(onFrame);
      video.play().catch(fail);
    };
    try{
      pc.addTransceiver("video",{direction:"recvonly"});
      const offer=await pc.createOffer();
      await pc.setLocalDescription(offer);
      if(rtc!==run)return;
      const result=await api("/rtc",{offer:offer.sdp,peer},16200);
      if(rtc!==run)return;
      if(result.code!==200||!result.data?.answer)throw Error();
      await pc.setRemoteDescription({type:"answer",sdp:result.data.answer});
    }catch{fail();}
  }
  toggle.onclick=()=>{if(rtc)stopVideo();else startVideo().catch(()=>stopVideo("视频连接失败，已返回原图。"));};
  const current = () => frame > 0 && performance.now() - received < 6000;
  const fresh = () => current() && frame !== consumed && !status?.busy;
  const canTake = () => fresh() && status?.control && status.state !== "running" && !runMessage;
  const canSend = () => manual && canTake() && !busy && !stopping;
  const canRun = () => fresh() && !started && !busy && !drag && !stopping &&
    status?.state === "live" && status.plan.length && $("review").checked;

  async function api(path, data, timeout) {
    const abort = new AbortController();
    if (path === "/frame") pendingFrame = abort;
    const timer = setTimeout(() => abort.abort(), timeout);
    try {
      const r = await fetch(path, {
        method: "POST", credentials: "same-origin", redirect: "error", cache: "no-store",
        signal: abort.signal, headers: {"Content-Type": "application/json", "X-Cast-Token": token},
        body: JSON.stringify(data)
      });
      if (r.status === 410 || r.status === 401 || r.status === 403) closeView("连接已结束或授权已失效");
      if (r.status !== 200) return {code:r.status};
      if (path === "/frame") {
        const id = Number(r.headers.get("X-Frame"));
        if (!Number.isSafeInteger(id) || id <= data.after ||
            r.headers.get("Content-Type")?.split(";")[0] !== "image/png") throw Error();
        const blob = await r.blob();
        if (blob.size > 4194304) throw Error();
        return {code:200, id, image:await createImageBitmap(blob)};
      }
      return {code:200, data:path === "/status" || path === "/rtc" ? await r.json() : null};
    } finally {
      clearTimeout(timer);
      if (pendingFrame === abort) pendingFrame = null;
    }
  }

  function cancelDrag() {
    const id = drag?.id;
    drag = null;
    if (id != null && screen.hasPointerCapture(id)) screen.releasePointerCapture(id);
  }
  function release() {
    manual = false;
    cancelDrag();
    $("review").checked = false;
  }
  function controls() {
    toggle.disabled=!rtc&&(!current()||busy||!!drag||stopping||paused);
    $("rtcPanel").hidden=!status?.rtc;
    $("screen").classList.toggle("armed", !!canSend());
    $("control").disabled = busy || !canTake();
    $("control").setAttribute("aria-pressed", String(manual));
    $("control").textContent = manual ? "退出接管" : "接管操作";
    $("mode").textContent = rtc ? "视频只读" : manual ? "手动接管" : status?.state === "running" ? "AI 操作中" : "只读";
    $("mode").classList.toggle("active", manual);
    $("guide").textContent = rtc ? "视频只读。触控与 AI 测试请先返回原图。" : status && !status.control ? "此会话未授权手动操作。" :
      manual ? "在画面上点按、拖动，或使用下方按键。" : "接管后可直接在画面上点按或拖动。";
    buttons.forEach(b => b.disabled = !canSend() || !!drag);
    $("run").disabled = !canRun();
    $("review").disabled = started || busy || !fresh() || status?.state !== "live";
  }
  function clearView(message) {
    epoch++;
    pendingFrame?.abort();
    release();
    frame = 0;
    samples = [];
    screen.hidden = true;
    screen.width = screen.height = 0;
    $("mask").hidden = false;
    $("mask").textContent = message;
    $("frame").textContent = "暂无画面";
    $("stats").textContent = "—";
    $("state").classList.remove("ready");
    $("state").textContent = ended ? "已结束" : paused ? "已暂停" : "等待画面";
    controls();
  }
  function reset(message) {
    if(rtc)stopVideo();
    status = null;
    after = 0;
    planKey = "";
    $("plan").replaceChildren();
    $("result").textContent = "";
    $("progress").textContent = "—";
    $("consent").hidden = true;
    $("notice").textContent = "";
    clearView(message);
  }
  function closeView(message) {
    ended = true;
    reset(message);
    $("stop").disabled = true;
    $("time").textContent = "00:00";
  }

  function update(s) {
    if (!states.includes(s.state) || typeof s.control !== "boolean" ||
        !Array.isArray(s.plan) || !s.plan.every(p => typeof p === "string") ||
        !Number.isSafeInteger(s.step) || !Number.isSafeInteger(s.total) ||
        !Number.isFinite(s.remaining)) throw Error();
    if (s.state === "closed") return closeView("本次会话已结束");
    status = s;
    reportLink(s);
    due = performance.now() + Math.max(0, s.remaining) * 1000;
    if (s.state === "waiting" && frame) clearView("等待模拟器重新就绪");
    if (s.busy) cancelDrag();
    if (!s.control || s.state === "running") {
      manual = false;
      cancelDrag();
    }
    if (["running", "passed", "failed"].includes(s.state)) {
      started = true;
      runMessage = "";
    }
    if (s.exploration) $("progress").previousElementSibling.textContent = "AI 自主探索";
    const key = JSON.stringify(s.plan);
    if (key !== planKey) {
      planKey = key;
      $("review").checked = false;
      $("plan").replaceChildren(...s.plan.map(text => {
        const item = document.createElement("li");
        item.textContent = text;
        return item;
      }));
    }
    if (s.exploration) {
      const m = s.exploration;
      $("progress").textContent = m.steps + " / " + m.limit + " 步";
      $("result").textContent = "已探测 " + m.states + " 个状态 · 达成 " + m.reached + "/" + m.targets +
        (s.state === "passed" ? " · 全部目标通过" : s.state === "failed" ? " · 已停止，目标未通过" : "");
      $("consent").hidden = started;
      $("consent").lastChild.textContent = "已核对探索范围，允许本次执行";
      $("run").hidden = false;
      $("run").textContent = started ? "本次探索已启动" : "启动自主探索";
      controls();
      return;
    }
    Array.from($("plan").children).forEach((item, i) => {
      item.className = i < s.step ? "done" : i === s.step && s.state === "running" ? "next" : "";
    });
    $("progress").textContent = s.total ? s.step + " / " + s.total : "未配置";
    $("result").textContent = !s.plan.length ? "此会话没有已批准的 AI 计划。" :
      runMessage || ({running:"正在执行，不可手动干预。", passed:"计划已通过，不可重复执行。",
        failed:"执行未通过，已停止后续步骤。", waiting:"正在准备模拟器。"}[s.state] ||
        (started ? "本次已提交，请核对执行结果。" : "开始后将退出手动接管，计划仅执行一次。"));
    $("consent").hidden = !s.plan.length || started;
    $("run").hidden = !s.plan.length;
    $("run").textContent = started ? "已提交本次计划" : "启动 AI 操作";
    controls();
  }
  async function watchStatus() {
    while (!ended) {
      if (!paused && !stopping) {
        const mark = epoch;
        try {
          const r = await api("/status", {}, 6000);
          if (mark === epoch) {
            if (r.code !== 200) throw Error();
            update(r.data);
          }
        } catch {
          if (mark === epoch) reset("连接中断，正在尝试重连");
        }
      }
      await sleep(1000);
    }
  }
  async function watchFrames() {
    while (!ended) {
      if (rtc || !status || status.state === "waiting" || paused || stopping || drag || busy) {
        await sleep(100);
        continue;
      }
      const mark = epoch, before = revision, tick = performance.now();
      let r;
      try {
        r = await api("/frame", {after}, 11000);
        if (mark !== epoch) continue;
        if (r.code === 204) continue;
        if (r.code !== 200) throw Error();
        if (drag || busy || revision !== before) continue;
        const {image} = r;
        if (!image.width || !image.height || image.width * image.height > 16777216) throw Error();
        if (screen.width !== image.width || screen.height !== image.height) {
          screen.width = image.width;
          screen.height = image.height;
        }
        ctx.drawImage(image, 0, 0);
        frame = after = r.id;
        received = performance.now();
        samples.push(received);
        samples = samples.filter(n => received - n <= 12000);
        $("frame").textContent = "帧 " + frame;
        $("state").textContent = "实时画面";
        $("state").classList.add("ready");
        screen.hidden = false;
        $("mask").hidden = true;
        controls();
      } catch {
        if (mark === epoch) {
          clearView("暂时无法核实画面，已解除接管");
          await sleep(900);
        }
      } finally {
        r?.image?.close();
        const cap = status?.fps;
        await sleep(cap >= 4 && cap <= 24 ? Math.max(0, 1000/cap - (performance.now()-tick)) : 70);
      }
    }
  }
  setInterval(() => {
    if (ended || paused) return;
    const now = performance.now();
    const left = Math.max(0, Math.ceil((due - now) / 1000));
    const pad = value => String(value).padStart(2,"0");
    $("time").textContent = status ? pad(Math.floor(left/60)) + ":" + pad(left%60) : "--:--";
    // Count actual video callbacks, not the requested cap or packets.
    // Tick independently of frames so a stalled display decays to zero.
    if (rtc?.count && now-rtc.updated>=500) {
      rtc.updated=now;
      const from=Math.max(rtc.start,now-3000);
      while(rtc.paints.length && rtc.paints[0]<=from)rtc.paints.shift();
      if(now-rtc.start>=500){
        const shown=rtc.paints.length*1000/(now-from);
        $("stats").textContent=video.videoWidth+" × "+video.videoHeight+" · 实显 "+shown.toFixed(1)+" fps";
        $("frame").textContent="视频帧 "+rtc.count;
      }
    }
    if (frame && !current()) clearView("画面已过期，正在等待新帧");
    if (frame) {
      const fps = (samples.length - 1) * 1000 / Math.max(1, now - samples[0]);
      $("stats").textContent = screen.width + " × " + screen.height + " · " + fps.toFixed(1) + " fps";
    }
  }, 300);

  async function send(data) {
    const run = data.op === "run";
    if (run ? !canRun() : !canSend() || drag) return;
    if (run) {
      started = true;
      runMessage = "正在提交计划…";
      release();
    }
    busy = true;
    consumed = frame;
    revision++;
    const mark = epoch;
    $("notice").textContent = run ? "" : "正在发送…";
    controls();
    try {
      const r = await api("/action", {...data,frame}, 30000);
      if (mark !== epoch) return;
      if (r.code !== 200) {
        if (run) runMessage = "计划请求未被接受，不自动重试。";
        clearView("操作未被接受，正在等待新画面");
      } else {
        if (run && runMessage) runMessage = "已提交，等待设备确认。";
        $("notice").textContent = run ? "" : "已发送，等待新画面";
      }
    } catch {
      if (mark === epoch) {
        if (run) runMessage = "未确认计划是否启动，不会重复发送。";
        reset("操作结果未知，请等待重新连接");
      }
    } finally {
      if (mark === epoch) {
        $("notice").textContent = "";
      }
      busy = false;
      controls();
    }
  }
  $("control").onclick = () => {
    if (busy || !canTake()) return;
    if (manual) release();
    else manual = true;
    controls();
  };
  $("review").onchange = controls;
  $("run").onclick = () => send({op:"run"});
  $("stop").onclick = async () => {
    if (stopping || ended) return;
    stopping = true;
    $("stop").disabled = true;
    reset("正在结束会话…");
    try {
      const r = await api("/action", {op:"stop"}, 12000);
      if (r.code === 200) return closeView("本次会话已结束");
    } catch { /* Never resubmit an ambiguous write. */ }
    if (!ended) closeView("未确认设备是否停止，请核对节点状态");
  };

  function point(event, rect) {
    return {x:Math.floor((event.clientX-rect.left)*screen.width/rect.width),
      y:Math.floor((event.clientY-rect.top)*screen.height/rect.height)};
  }
  const inside = p => p.x >= 0 && p.x < screen.width && p.y >= 0 && p.y < screen.height;
  screen.onpointerdown = e => {
    if (!canSend() || drag || !e.isPrimary || e.button !== 0) return;
    const rect = screen.getBoundingClientRect(), p = point(e,rect);
    if (!inside(p)) return;
    e.preventDefault();
    screen.setPointerCapture(e.pointerId);
    drag = {id:e.pointerId, rect, p, x:e.clientX, y:e.clientY};
    controls();
  };
  screen.onpointerup = e => {
    if (drag?.id !== e.pointerId) return;
    const start = drag, p = point(e,start.rect);
    cancelDrag();
    controls();
    if (!canSend() || !inside(p)) return;
    send(Math.hypot(e.clientX-start.x,e.clientY-start.y) < 7
      ? {op:"tap",...start.p} : {op:"swipe",...start.p,x2:p.x,y2:p.y});
  };
  screen.onpointercancel = screen.onlostpointercapture = e => {
    if (drag?.id === e.pointerId) { cancelDrag(); controls(); }
  };
  $("back").onclick = () => send({op:"back"});
  document.querySelectorAll("[data-dir]").forEach(btn => {
    btn.onclick = () => {
      const [dx,dy] = {up:[0,-1],down:[0,1],left:[-1,0],right:[1,0]}[btn.dataset.dir];
      const x = n => Math.floor(screen.width * (.5 + .2*n));
      const y = n => Math.floor(screen.height * (.5 + .2*n));
      send({op:"swipe",x:x(-dx),y:y(-dy),x2:x(dx),y2:y(dy)});
    };
  });
  function pause() {
    if (ended || stopping) return;
    paused = true;
    reset("窗口已暂停，返回后将以只读模式重连");
  }
  function resume() {
    if (!document.hidden) paused = false;
  }
  document.addEventListener("visibilitychange", () => document.hidden ? pause() : resume());
  window.addEventListener("blur", pause);
  window.addEventListener("focus", resume);
  window.addEventListener("pagehide", pause);
  window.addEventListener("pageshow", resume);
  window.addEventListener("resize", () => {cancelDrag(); controls();});
  watchStatus();
  watchFrames();
})();
