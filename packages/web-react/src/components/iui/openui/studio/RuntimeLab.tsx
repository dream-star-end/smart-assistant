import { useLayoutEffect, useRef, useState } from "react";
import { parseFilm } from "../cinema/layers";
import { CinemaView } from "../cinema/entry";
import { Timeline } from "../Timeline";
import { openLab, type Reason } from "./labRunner";
import { parseFrame } from "./paintFrame";
import { LabSurface } from "./LabSurface";

type Props = {
  title: string; mode: "canvas" | "three" | "cinema"; script: string; inputs: number[]; duration: number;
};
const messages: Record<Reason, string> = {
  unsupported: "当前浏览器暂不支持运行该互动实验，请升级浏览器或刷新页面后重试。",
  busy: "已有两个互动实验正在运行，请先停止其中一个再启动。",
  invalid: "该互动实验暂时无法运行，可尝试让助手重新生成。",
  timeout: "实验计算耗时较长，已自动停止。",
  idle: "已暂停以节省设备资源，可从当前位置继续。",
};
const button = "min-h-11 cursor-pointer rounded-lg border border-border bg-surface px-3 text-meta font-medium text-accent-strong hover:bg-accent-soft focus-visible:ring-2 focus-visible:ring-ring";

export function RuntimeLab({ title, mode, script, inputs, duration }: Props) {
  const panel = useRef<HTMLDivElement>(null);
  const runner = useRef<ReturnType<typeof openLab>>(undefined);
  const [active, setActive] = useState(false);
  const [failure, setFailure] = useState<Reason>();
  const [frame, paint] = useState<unknown>();
  const [time, change] = useState(0);
  const params = JSON.stringify(inputs);
  useLayoutEffect(() => {
    if (!active) return;
    const close = (reason?: Reason) => {
      runner.current?.dispose();
      runner.current = undefined;
      setFailure(reason);
      paint(undefined);
      setActive(false);
    };
    if (document.hidden) { close("idle"); return; }
    const owner = openLab(script, data => {
      // A malformed frame must not repeatedly create/destroy a GPU context.
      if (!(mode === "cinema" ? parseFilm(data, true) : parseFrame(mode, data))) { close("invalid"); return; }
      paint(data);
    }, close);
    if (!owner) return;
    runner.current = owner;
    const hide = () => { if (document.hidden) close("idle"); };
    const leave = () => close("idle");
    const observer = typeof IntersectionObserver === "function" ?
      new IntersectionObserver(entries => {
        if (runner.current === owner && entries.some(e => !e.isIntersecting)) leave();
      }) : null;
    observer?.observe(panel.current!);
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", leave);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", leave);
      observer?.disconnect();
      owner.dispose();
      runner.current = undefined;
    };
  }, [script, mode, active]);
  useLayoutEffect(() => {
    if (active) runner.current?.request(time, JSON.parse(params));
  }, [active, time, params, script]);

  return (
    <div ref={panel} data-oui-lab={mode} className="grid min-w-0 grid-cols-1 gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong className="text-section font-semibold">{active && frame !== undefined && mode === "cinema" ? "隔离实验" : title}</strong>
        <button type="button" className={button} onClick={() => {
          setFailure(undefined); paint(undefined); setActive(!active);
        }}>{active ? "停止实验" : "启动实验"}</button>
      </div>
      {failure && <div role="status" data-lab-failure={failure} className="text-meta text-muted">{messages[failure]}</div>}
      {!active && !failure && <span className="text-meta text-muted">{mode === "cinema" ? "沉浸光影" : mode === "three" ? "三维" : "二维"} · 点击后在本机隔离计算，不发送数据</span>}
      {active && (frame === undefined ? <span role="status" className="text-meta text-muted">正在准备画布…</span> : mode === "cinema" ? (
        <CinemaView title={title} layers={frame} duration={duration / 1000} initialTime={time} onTime={change} />
      ) : (
        <>
          <LabSurface {...{ mode, frame, title }} />
          <Timeline title="实验时间" current={time} change={change} from={0} to={duration / 1000}
            durationMs={duration} unit=" 秒" streaming={false} />
        </>
      ))}
    </div>
  );
}
