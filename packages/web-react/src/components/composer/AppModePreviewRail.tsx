import { useEffect, useRef, useState } from "react";
import { useChatLiveContext, useChatLiveVersion } from "../../hooks/chatLiveContext";
import { Button } from "../ui";
import { DeviceSimulator } from "./HarmonySimulator";
import type { Platform } from "./harmonyVideo";

const platforms = { harmony: "鸿蒙", android: "安卓", ios: "iOS" } as const;
type Request = { platform: Platform; id: string };

// Read a bounded, exact first line from a *new* assistant row in this session.
// The hint can select a platform; it never conveys approval, an artifact or input.
function useDeviceRequest(): Request | undefined {
  const live = useChatLiveContext();
  const sid = live?.activeId;
  useChatLiveVersion(live?.source, !!sid && !live?.demo);
  const [since] = useState(Date.now);
  const row = sid && live && !live.demo ? live.source.getMessages(sid).at(-1) : undefined;
  if (row?.role !== "assistant" || row.ts < since) return;
  const match = /^【设备预览：(鸿蒙|Android|iOS)】(?:\r?\n|$)/.exec(row.text.slice(0, 32));
  if (match) return { platform: match[1] === "鸿蒙" ? "harmony" : match[1].toLowerCase() as Platform, id: row.id };
}

function Preview() {
  const [platform, select] = useState<Platform>("harmony");
  const [active, setActive] = useState(false);
  const [request, setRequest] = useState<Request>();
  const hint = useDeviceRequest();
  const seen = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!hint || seen.current === hint.id) return;
    seen.current = hint.id;
    if (active) return; // Do not tear down a running device on a new suggestion.
    select(hint.platform);
    setRequest(hint);
  }, [hint?.id, hint?.platform, active]);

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
      <section className="min-w-0" aria-label="运行状态">
        <DeviceSimulator key={platform} platform={platform} embedded requestId={request?.id}
          onActive={value => { setActive(value); if (value) setRequest(undefined); }} />
      </section>
      <section aria-label="Agent 控制" className="text-caption text-muted">
        {active ? "切换系统会释放当前实例。操作权限仅限本次预览。" :
          request ? "Agent 建议验证此平台。仅在你确认测试包后启动。" :
          "可手动启动，或先授权测试包，等 Agent 请求预览。"}
      </section>
    </aside>
  );
}

export function AppModePreviewRail() {
  const live = useChatLiveContext();
  return <Preview key={live?.activeId} />;
}
