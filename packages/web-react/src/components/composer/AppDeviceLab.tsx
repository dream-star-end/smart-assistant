import { useState } from "react";
import { Button } from "../ui";

declare const __CLARVY_DEVICE_ZIP__: string;

const archive = typeof __CLARVY_DEVICE_ZIP__ === "string" ? __CLARVY_DEVICE_ZIP__ : "";
const cli = 'python3 -B device_lab';

export function AppDeviceLab() {
  const [os, setOs] = useState<"android" | "harmony">("android");
  const [app, setApp] = useState("org.clarvy.inspection");
  const [install, setInstall] = useState(false);
  const valid = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*){1,20}$/.test(app);
  const list = cli + " devices --target " + os;
  const args = os === "android" && install ? ' --artifact "$APK" --digest "$SHA256"' : "";
  const open = cli + " open --target " + os + ' --device "$ID" --app ' + app + ' --isolated' + args;
  return (
    <section className="grid min-w-0 gap-3 text-body" aria-label="真机调试连接">
      <div className="oc-surface-card grid min-w-0 gap-2 p-3">
        <strong>在连接手机的电脑上调试</strong>
        <p className="text-meta text-muted">使用独占的测试手机。画面和控制都留在本机，从简不接收设备编号、屏幕或原始日志。</p>
        {archive ? <a className="justify-self-start font-medium underline underline-offset-4" href={archive}
          download="Clarvy-Device-Lab.zip">下载本机调试工具</a> :
          <p className="text-meta">请使用 AppKit 的 device_lab 目录。</p>}
        <div className="flex flex-wrap gap-2">
          {(["android", "harmony"] as const).map((id) => <Button type="button" key={id}
            variant={id === os ? "primary" : "secondary"} aria-pressed={id === os}
            onClick={() => { setOs(id); setInstall(false); }}>{id === "android" ? "Android 调试" : "鸿蒙调试"}</Button>)}
        </div>
        <p className="text-meta text-muted">Linux 或 Mac 需 Python 3.10+ 和 {os === "android" ? "ADB" : "HDC"}。用 USB 数据线连接，在测试手机上开启调试并允许本机连接。在解压目录执行：</p>
        <code className="break-all rounded-lg bg-surface p-2 font-mono text-caption">{list}</code>
      </div>
      <div className="oc-surface-recessed grid min-w-0 gap-2 rounded-xl p-3">
        <label className="grid min-w-0 gap-1 font-medium">应用包名
          <input className="min-w-0 rounded-xl border border-border bg-surface p-2 text-fg"
            autoComplete="off" spellCheck={false} value={app} maxLength={200} onChange={(event) => setApp(event.target.value)} />
        </label>
        {os === "android" ? <label className="flex items-center gap-2 text-meta">
          <input type="checkbox" checked={install} onChange={(e) => setInstall(e.target.checked)} />
          允许在本机确认首次安装测试 APK
        </label> : <p className="text-meta">先自行安装设备授权的调试 HAP。默认 EntryAbility，可在命令后添加 --ability 指定入口。</p>}
        {os === "android" && install && <p className="text-meta text-muted">
          需要 aapt2、apksigner 和 JDK。在本机设置 APK 为已签名包路径、SHA256 为已核准的摘要。不会覆盖已安装应用。
        </p>}
        <p className="text-meta text-muted">在本机终端把目标设备的 ready 编号设为变量 ID，再执行以下命令。只能操作你有权调试的应用。</p>
        {valid ? <code className="break-all rounded-lg bg-surface p-2 font-mono text-caption">{open}</code>
          : <p role="alert" className="text-meta text-danger-fg">请填写有效包名，例如 org.clarvy.inspection。</p>}
      </div>
      <p className="text-meta text-muted">用同一台电脑打开终端给出的临时地址，先启动应用、开始预览，再按需允许点按和滑动。勿转发地址。默认 5 分钟失效，Ctrl+C 结束。iOS 暂不支持此控制方式。</p>
    </section>
  );
}
