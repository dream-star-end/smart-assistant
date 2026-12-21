import { useEffect, useRef, useState } from "react";
import { useChatLiveContext, useChatLiveVersion } from "../../hooks/chatLiveContext";
import { Button } from "../ui";
import { DeviceSimulator } from "./HarmonySimulator";
import type { Platform } from "./harmonyVideo";

const platforms = { harmony: "鸿蒙", android: "安卓", ios: "iOS" } as const;
const buildBrief = "请先识别本会话的 Android 项目，目标不明确时先询问我。使用平台 Android 预览工具隔离构建测试 APK，验签后在右侧提供本次构建的安装预览；不要用内置演示包替代。";
type Props = { onDraft?: (brief: string) => void };
type Request = { platform: Platform; id: string; projectDigest?: string };

// A new assistant row can identify a build, never approve it or supply a path.
function useDeviceRequest(): Request | undefined {
  const live = useChatLiveContext();
  const sid = live?.activeId;
  useChatLiveVersion(live?.source, !!sid && !live?.demo);
  const row = sid && live && !live.demo ? live.source.getMessages(sid).at(-1) : undefined;
  const [initial] = useState(() => ({ since: Date.now(), id: row?.id }));
  if (!sid || !live || row?.role !== "assistant" || row.ts < initial.since || row.id === initial.id) return;
  const match = /^【设备预览：(鸿蒙|Android|iOS)(?:#([a-f0-9]{64}))?】(?:\r?\n|$)/.exec(row.text.slice(0, 96));
  if (!match || (match[2] && match[1] !== "Android")) return;
  if (!match[0].endsWith("\n") && live.source.getSession?.(sid)?._streamingAssistant?.id === row.id) return;
  return { platform: match[1] === "鸿蒙" ? "harmony" : match[1].toLowerCase() as Platform,
    id: row.id, projectDigest: match[2] };
}

function Preview({ onDraft }: Props) {
  const [platform, select] = useState<Platform>("harmony");
  const [active, setActive] = useState(false);
  const [request, setRequest] = useState<Request>();
  // Keep the artifact mounted after the one-shot request is consumed.
  const [project, setProject] = useState<Request>();
  const [pending, setPending] = useState<Request>();
  const hint = useDeviceRequest();
  const seen = useRef<string | undefined>(undefined);
  function show(h: Request) {
    if (h.projectDigest) { setProject(h); setPending(undefined); }
    select(h.platform);
    setRequest(h);
  }
  useEffect(() => {
    if (!hint || seen.current === hint.id) return;
    seen.current = hint.id;
    if (active) {
      if (hint.projectDigest) setPending(hint);
      return;
    }
    // A generic Android hint must not silently replace a selected project with the demo.
    if (hint.platform === "android" && project && !hint.projectDigest) return;
    show(hint);
  }, [hint?.id, hint?.platform, hint?.projectDigest, active, project]);
  const selected = platform === "android" ? project : undefined;

  return (
    <aside
      className="grid max-h-[64dvh] min-w-0 gap-3 overflow-y-auto rounded-2xl border border-border bg-surface p-3 shadow-sm"
      aria-label="应用开发右侧预览工作台"
      data-testid="composer-app-preview-rail"
    >
      <header className="flex flex-wrap items-center justify-between gap-2">
        <strong className="text-meta">应用开发预览</strong>
        <div role="group" aria-label="预览平台" className="flex flex-wrap gap-1">
          {(Object.keys(platforms) as Platform[]).map(id => (
            <Button key={id} type="button" aria-pressed={platform === id}
              variant={platform === id ? "primary" : "secondary"}
              onClick={() => {
                if (platform === id) return;
                setRequest(undefined); setActive(false); select(id);
              }}>{platforms[id]}</Button>
          ))}
        </div>
      </header>
      {pending && (active ? <p className="text-meta" role="status">Android 有新构建，释放当前实例后可查看。</p> :
        <Button type="button" variant="secondary" onClick={() => show(pending)}>查看新的 Android 构建</Button>)}
      {platform === "android" && <div className="flex flex-wrap items-center gap-2 text-meta">
        <span>{selected ? "当前项目测试包" : "内置演示包"}</span>
        {!active && onDraft && <Button type="button" variant="secondary"
          onClick={() => onDraft(buildBrief)}>构建当前项目</Button>}
        {!active && selected && <Button type="button" variant="secondary" onClick={() => {
          setProject(undefined); setRequest(undefined);
        }}>返回演示包</Button>}
      </div>}
      <section className="min-w-0" aria-label="运行状态">
        <DeviceSimulator key={platform + ":" + (selected?.id ?? "")} platform={platform} embedded
          projectDigest={selected?.projectDigest} requestId={request?.id}
          onActive={value => { setActive(value); if (value) setRequest(undefined); }} />
      </section>
      <section aria-label="Agent 控制" className="text-caption text-muted">
        {active ? "切换系统会释放当前实例。操作权限仅限本次预览。" :
          request ? "Agent 建议验证此平台。仅在你确认测试包后启动。" :
          platform === "android" && onDraft ? "构建指令会填入输入框，发送后由 Agent 处理。安装前需确认测试包。" :
          "可手动启动，或先授权测试包，等 Agent 请求预览。"}
      </section>
    </aside>
  );
}

export function AppModePreviewRail(props: Props) {
  const live = useChatLiveContext();
  return <Preview key={live?.activeId} {...props} />;
}
