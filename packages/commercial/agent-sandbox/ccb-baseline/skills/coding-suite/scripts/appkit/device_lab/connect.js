(() => {
  "use strict";
  let token = location.hash.slice(1);
  history.replaceState(null, "", location.pathname);
  if (location.protocol !== "http:" || location.hostname !== "127.0.0.1" || window !== window.top ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(token)) token = "";
  const $ = id => document.getElementById(id);
  let target = "android", mode = "usb", busy = false;
  const wifi = () => mode === "wifi";
  const pairing = () => wifi() && target === "android" && $("pairing").open;
  const text = id => $(id).value.trim();

  function endpoint(address) {
    const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):([1-9]\d{0,4})$/.exec(address);
    if (!match || +match[5] > 65535) return false;
    const octets = match.slice(1, 5);
    if (octets.some(s => Number(s) > 255 || String(Number(s)) !== s)) return false;
    const [a,b,,d] = octets.map(Number);
    return d !== 0 && d !== 255 && (a === 10 || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168));
  }

  function tell(message, error = false, pair = false) {
    const out = $(pair ? "pairNotice" : "notice");
    out.textContent = message;
    out.classList.toggle("error", error);
  }

  function reason() {
    if (wifi()) {
      if (!endpoint(text("address"))) return "请输入手机显示的私网 IPv4 地址和连接端口。";
      if (target === "android" && text("address") === text("pairAddress")) return "请改用无线调试主页的连接端口。";
    } else if (!$("device").value || $("device").selectedOptions[0].disabled) {
      return "请列出设备，再选择已就绪的测试机。";
    }
    if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*){1,20}$/.test(text("app"))) return "请检查应用包名。";
    if (target === "harmony" && !/^[A-Za-z_][A-Za-z0-9_.]{0,127}$/.test(text("ability"))) return "请检查入口 Ability 名称。";
    if (!$("agree").checked) return "请核对目标并确认独占调试授权。";
    return "";
  }

  function render() {
    $("setup").disabled = $("stop").disabled = busy || !token;
    $("open").disabled = !!reason();
    $("pair").disabled = !pairing() || !$("trust").checked ||
      !endpoint(text("pairAddress")) || !/^\d{6}$/.test($("code").value);
  }

  function clearCode() {
    $("code").value = "";
    $("trust").checked = false;
  }
  function choose(system, link) {
    target = system;
    mode = link;
    for (const id of ["usb", "wifi", "android", "harmony"]) {
      $(id).setAttribute("aria-pressed", String(id === mode || id === target));
    }
    $("wired").hidden = wifi();
    $("wireless").hidden = !wifi();
    $("entry").hidden = $("hdc").hidden = target !== "harmony";
    $("pairing").hidden = $("portTip").hidden = target !== "android";
    $("pairing").open = false;
    $("device").replaceChildren(new Option("请先列出设备", ""));
    $("agree").checked = false;
    $("pairAddress").value = $("address").value = "";
    clearCode();
    tell("", false, true);
    tell(token ? reason() : "授权不存在，请使用本机启动器重新打开。", !token);
    render();
  }

  async function request(op, body) {
    if (busy || !token) return;
    busy = true;
    render();
    const pair = op === "pair";
    tell("正在等待本机响应…", false, pair);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 60000);
    try {
      const response = await fetch("/api/" + op, {
        method:"POST", headers: {Authorization:"Bearer " + token, "Content-Type":"application/json"},
        body:JSON.stringify(body), mode:"same-origin", redirect:"error", credentials:"omit",
        cache:"no-store", signal:controller.signal,
      });
      if (!token) return;
      if (response.status === 401 || response.status === 403) {
        token = "";
        tell("授权已失效，请重新启动客户端。", true);
        if (pair) tell("", false, true);
        return;
      }
      const data = await response.json();
      if (!response.ok) {
        tell(typeof data.error === "string" ? data.error : "请检查手机授权与调试工具。", true, pair);
        return;
      }
      if (op === "devices") {
        if (!Array.isArray(data.devices)) throw Error();
        const states = new Map([["ready","已就绪"],["unauthorized","未授权"],["offline","离线"]]);
        let ready = 0;
        for (const {id,state} of data.devices) {
          if (!states.has(state) || typeof id !== "string" || !/^[\w][\w.:-]{0,127}$/.test(id) ||
              id.includes(":") || /_adb-tls-/.test(id)) continue;
          const option = new Option(id + " · " + states.get(state), id);
          option.disabled = state !== "ready";
          if (!option.disabled) ready++;
          $("device").add(option);
        }
        $("device").selectedIndex = 0;
        tell(ready ? "请选择已就绪的测试设备。" : "没有就绪的 USB 设备，请检查数据线和手机授权。");
      } else {
        if (data.ok !== true) throw Error();
        if (pair) {
          tell("配对完成。请回到无线调试主页，另填连接地址。", false, true);
          tell(reason());
          $("address").focus();
        } else if (op === "open") {
          location.replace("/#" + token);
          token = "";
        } else {
          token = "";
          tell("本机向导已退出。");
        }
      }
    } catch {
      if (op === "open" || op === "stop") token = "";
      tell("无法确认操作结果。请先检查本机与手机状态，勿重复提交。", true, pair);
    } finally {
      clearTimeout(timeout);
      busy = false;
      render();
    }
  }

  addEventListener("DOMContentLoaded", () => {
    choose("android", "usb");
    for (const id of ["android","harmony"]) $(id).onclick = () => choose(id, mode);
    for (const id of ["usb","wifi"]) $(id).onclick = () => choose(target, id);
    $("scan").onclick = () => {
      $("device").replaceChildren(new Option("请选择设备", ""));
      $("agree").checked = false;
      void request("devices", {target});
    };
    for (const id of ["device","app","ability","address","agree"]) {
      $(id).oninput = () => {
        if (id !== "agree") $("agree").checked = false;
        tell(reason() || "已就绪。请确认测试手机与包名无误。");
        render();
      };
    }
    $("pairing").ontoggle = () => {
      if (!$("pairing").open) clearCode();
      render();
    };
    for (const id of ["pairAddress","code","trust"]) {
      $(id).oninput = () => {
        if (id === "pairAddress") clearCode();
        if (id !== "trust") $("trust").checked = false;
        $("agree").checked = false;
        tell("", false, true);
        tell(reason());
        render();
      };
    }
    $("pair").onclick = () => {
      if (!pairing() || $("pair").disabled) return;
      const payload = {address:text("pairAddress"), code:$("code").value};
      clearCode();
      $("agree").checked = false;
      void request("pair", payload);
      payload.code = "";
    };
    $("open").onclick = () => {
      if (reason()) return;
      clearCode();
      $("agree").checked = false;
      void request("open", {target, mode, isolated:true, app:text("app"),
        device:wifi() ? text("address") : $("device").value,
        ability:target === "harmony" ? text("ability") : "EntryAbility"});
    };
    $("stop").onclick = () => { clearCode(); void request("stop", {}); };
    addEventListener("pagehide", () => { token = ""; clearCode(); render(); });
  });
})();
