import { useState } from "react";
import { Button } from "../ui";

declare const __CLARVY_DEVICE_ZIP__: string;

const archive = typeof __CLARVY_DEVICE_ZIP__ === "string" ? __CLARVY_DEVICE_ZIP__ : "";

export function AppDeviceLab() {
  const [os, setOs] = useState<"android" | "harmony">("android");
  const [windows, setWindows] = useState(false);
  const [wifi, setWifi] = useState(false);
  const [app, setApp] = useState("org.clarvy.inspection");
  const [install, setInstall] = useState(false);
  const valid = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*){1,20}$/.test(app);
  const cli = windows ? "py -3 -I -B .\\device_lab\\__main__.py" : "python3 -B device_lab";
  const select = wifi ? '--connect "$ADDRESS"' : '--device "$ID"';
  const args = os === "android" && install ? ' --artifact "$APK" --digest "$SHA256"' : "";
  const open = cli + " open --target " + os + " " + select + " --app " + app + " --isolated" + args;
  const list = cli + " devices --target " + os;
  return (
    <section className="grid min-w-0 gap-3 text-body" aria-label="真机调试连接">
      <div className="oc-surface-card grid min-w-0 gap-2 p-3">
        <strong>1 · 在调试电脑上启动</strong>
        <p className="text-meta text-muted">工具在本机运行。请使用独占测试机，只在本机向导输入设备信息和配对码，不要发到对话里。</p>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant={windows ? "primary" : "secondary"} aria-pressed={windows}
            onClick={() => setWindows(true)}>Windows</Button>
          <Button type="button" variant={!windows ? "primary" : "secondary"} aria-pressed={!windows}
            onClick={() => setWindows(false)}>Mac / Linux</Button>
          {archive && <a className="font-medium underline underline-offset-4" href={archive}
            download="Clarvy-Device-Lab.zip">下载调试工具</a>}
        </div>
        <p className="text-meta text-muted">标准版需要 Python 3.10+ 和 {os === "android" ? "Android SDK 的 adb" : "DevEco 的 hdc"}，不含 SDK。
          {windows ? "解压后双击 device_lab 里的 Start-Device-Lab.cmd，保留终端，浏览器将打开连接向导。"
            : "解压后在终端执行下方命令，在同一台电脑打开临时地址。"}</p>
        {!windows && <code className="break-all rounded-lg bg-surface p-2 font-mono text-caption">{cli} desktop</code>}
      </div>
      <div className="oc-surface-card grid min-w-0 gap-2 p-3">
        <strong>2 · 在本机向导连接手机</strong>
        <div className="flex flex-wrap gap-2" role="group" aria-label="手机系统">
          {(["android", "harmony"] as const).map((id) => <Button type="button" key={id}
            variant={id === os ? "primary" : "secondary"} aria-pressed={id === os}
            onClick={() => { setOs(id); setInstall(false); }}>{id === "android" ? "Android 调试" : "鸿蒙调试"}</Button>)}
        </div>
        <div className="flex flex-wrap gap-2" role="group" aria-label="连接方式">
          <Button type="button" variant={!wifi ? "primary" : "secondary"} aria-pressed={!wifi}
            onClick={() => setWifi(false)}>USB 数据线</Button>
          <Button type="button" variant={wifi ? "primary" : "secondary"} aria-pressed={wifi}
            onClick={() => setWifi(true)}>无线调试</Button>
        </div>
        <p className="text-meta text-muted">{!wifi ? "用 USB 数据线连接并在手机上授权。列出设备后手动选择已就绪的目标。"
          : os === "android" ? "连接同一可信局域网。在手机开发者选项中开启无线调试。首次在本机填写配对地址和六位码，配对后改用无线调试主页的连接端口。"
          : "使用开发者已授权的 HDC 私网地址和端口。工具不会开启手机端口。未开放无线调试时请使用 USB。"}</p>
        <p className="text-meta text-muted">{os === "harmony" ? "先手动安装调试 HAP，确认入口 Ability。" : ""}
          核对包名，连接后启动应用、开始预览，再按需允许点按和滑动。结束后关闭手机调试并撤销不需要的授权。</p>
      </div>
      <details className="oc-surface-recessed min-w-0 rounded-xl p-3">
        <summary className="cursor-pointer font-medium">高级选项 · 命令行与首次安装</summary>
        <div className="mt-2 grid min-w-0 gap-2">
          <label className="grid min-w-0 gap-1 font-medium">应用包名
            <input className="min-w-0 rounded-xl border border-border bg-surface p-2 text-fg"
              autoComplete="off" spellCheck={false} value={app} maxLength={200} onChange={(event) => setApp(event.target.value)} />
          </label>
          {os === "android" && <label className="flex items-center gap-2 text-meta">
            <input type="checkbox" checked={install} onChange={(e) => setInstall(e.target.checked)} />
            允许在本机确认首次安装测试 APK
          </label>}
          {os === "android" && install && <p className="text-meta text-muted">
            需要 aapt2、apksigner 和 JDK。在本机设置 APK 为已签名包路径、SHA256 为已核准的摘要。不会覆盖已安装应用。
          </p>}
          <p className="text-meta text-muted">在本机{windows ? " PowerShell " : "终端"}中，{wifi
            ? "先完成授权，将私网 IPv4 和连接端口（如 192.168.1.20:37185）设为变量 ADDRESS。"
            : "把下方列表中目标设备的 ready 编号设为变量 ID。"}</p>
          {!wifi && <code className="break-all rounded-lg bg-surface p-2 font-mono text-caption">{list}</code>}
          {valid ? <code className="break-all rounded-lg bg-surface p-2 font-mono text-caption">{open}</code>
            : <p role="alert" className="text-meta text-danger-fg">请填写有效包名，例如 org.clarvy.inspection。</p>}
        </div>
      </details>
      <p className="text-meta text-muted">临时地址仅供本机使用，不要转发。默认会话 5 分钟，Ctrl+C 结束。iOS 暂不支持此控制方式。</p>
    </section>
  );
}
