import { StrictMode, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { MediaGenerationJob } from "@openclaude/protocol/mediaGeneration";
import { Composer } from "../../src/components/Composer";
import { Markdown } from "../../src/components/Markdown";
import { MediaTaskCenter } from "../../src/components/MediaTaskCenter";
import { MessageRenderer } from "../../src/components/MessageRenderer";
import { ModelSelector } from "../../src/components/ModelSelector";
import { SettingsCenter } from "../../src/components/SettingsCenter";
import { Sidebar } from "../../src/components/Sidebar";
import { MessageFeedbackDialog } from "../../src/components/chat/MessageFeedbackDialog";
import { TurnCostReminder } from "../../src/components/chat/TurnCostReminder";
import { MemoryWorkspaceView } from "../../src/components/manage/MemoryWorkspaceView";
import { ConnectorsTab } from "../../src/components/settings/ConnectorsTab";
import { CommunityTutorials } from "../../src/components/tutorials/CommunityTutorials";
import { ToastProvider, TooltipProvider } from "../../src/components/ui";
import { useUnreadSessions } from "../../src/hooks/useUnreadSessions";
import { createMemoryAuthSession } from "../../src/lib/authSession";
import type { MediaRef } from "../../src/lib/chat/frames";
import type { ChatMessage } from "../../src/lib/chat/model";
import { TUTORIAL_CASE_BY_ID } from "../../src/lib/tutorialCaseCatalog";
import type { User } from "../../src/lib/types";
import "./windowGlobals";

const mediaTaskAuth = createMemoryAuthSession(() => {}, "browser-media-token");
const connectorsAuth = createMemoryAuthSession(() => {}, "browser-connectors-token");
const memoryAuth = createMemoryAuthSession(() => {}, "browser-memory-token");
const communityTutorialAuth = createMemoryAuthSession(() => {}, "browser-community-token");
const feedbackAuth = createMemoryAuthSession(() => {}, "browser-feedback-token");

function MediaTaskProbe() {
  const [liveJob, setLiveJob] = useState<MediaGenerationJob | null>(null);
  const [open, setOpen] = useState(false);
  window.__pushMediaJob = setLiveJob;
  window.__openMediaTask = setOpen;
  return (
    <MediaTaskCenter
      open={open}
      auth={mediaTaskAuth}
      liveJob={liveJob}
      onOpenChange={setOpen}
    />
  );
}

const uploadStub = async (file: File): Promise<MediaRef> => {
  window.__uploads.push(file.name);
  return { kind: "file", url: "https://stub.invalid/browser-test", filename: file.name };
};

function ComposerProbe() {
  const [state, setState] = useState({ busy: false, stopping: false });
  window.__setComposerState = (busy, stopping) => setState({ busy, stopping });
  return (
    <>
      {state.busy && <TurnCostReminder credits="731" />}
      <Composer
        onSend={(text, media) => {
          window.__sends.push({ text, mediaCount: media?.length ?? 0 });
        }}
        busy={state.busy}
        stopping={state.stopping}
        onStop={() => { window.__composerStops += 1; }}
        onUpload={uploadStub}
        onSetGoal={async () => {}}
        onGoalAction={async () => {}}
      />
    </>
  );
}

function FeedbackProbe() {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLElement | null>(null);
  return (
    <>
      <button
        type="button"
        onClick={(event) => {
          triggerRef.current = event.currentTarget;
          setOpen(true);
        }}
      >
        打开消息反馈
      </button>
      <MessageFeedbackDialog
        open={open}
        onOpenChange={setOpen}
        auth={feedbackAuth}
        sessionId="browser-session"
        context={{
          traceId: "browser-trace",
          messageId: "browser-message",
          role: "assistant",
          errorCode: null,
          textPreview: "BROWSER_FEEDBACK_EXCERPT",
        }}
        returnFocus={triggerRef.current}
      />
    </>
  );
}

type QuoteProbe = {
  messageId: string;
  role: "user" | "assistant";
  text: string;
};

const quoteAssistant: ChatMessage = {
  id: "assistant-quote-probe",
  role: "assistant",
  text: "这是需要被引用的完整回答",
  ts: 1,
};

function MessageQuoteProbe() {
  const [replyTo, setReplyTo] = useState<QuoteProbe | null>(null);
  return (
    <>
      <MessageRenderer
        message={quoteAssistant}
        sig="assistant-quote-probe"
        isLast
        sending={false}
        inActiveTurn
        turnFinalAssistant
        cb={{
          onQuote: (message: ChatMessage) => setReplyTo({
            messageId: message.id,
            role: message.role as "user" | "assistant",
            text: message.text,
          }),
        } as never}
        onRespondPermission={() => {}}
      />
      <Composer
        {...({
          onSend: (text: string, _media?: MediaRef[], quote?: QuoteProbe) => {
            window.__messageQuote.sends.push({
              text,
              ...(quote ? { replyTo: quote } : {}),
            });
          },
          replyTo,
          onCancelReply: () => setReplyTo(null),
        } as React.ComponentProps<typeof Composer>)}
      />
    </>
  );
}

export function mountCoreWorkspaceProbes(): void {
  const codingRouteProbe = document.createElement("div");
  codingRouteProbe.id = "coding-assistant-route-root";
  codingRouteProbe.dataset.testid = "coding-assistant-route-probe";
  codingRouteProbe.textContent = `CODING_ASSISTANT_ROUTE:${TUTORIAL_CASE_BY_ID["coding-swe-bench-fix"].suggestion.modelId}`;
  document.body.appendChild(codingRouteProbe);

  createRoot(document.getElementById("community-tutorial-root")!).render(
    <StrictMode>
      <TooltipProvider>
        <ToastProvider>
          <CommunityTutorials auth={communityTutorialAuth} />
        </ToastProvider>
      </TooltipProvider>
    </StrictMode>,
  );

  createRoot(document.getElementById("memory-report-root")!).render(
    <StrictMode>
      <TooltipProvider>
        <ToastProvider>
          <MemoryWorkspaceView
            embedded
            auth={memoryAuth}
            agentId="main"
            agents={[{ id: "main", name: "全能助手" }]}
          />
        </ToastProvider>
      </TooltipProvider>
    </StrictMode>,
  );

  createRoot(document.getElementById("connectors-root")!).render(
    <StrictMode><ConnectorsTab auth={connectorsAuth} /></StrictMode>,
  );

  createRoot(document.getElementById("media-task-root")!).render(
    <StrictMode><MediaTaskProbe /></StrictMode>,
  );

  createRoot(document.getElementById("root")!).render(
    <StrictMode><ComposerProbe /></StrictMode>,
  );

  createRoot(document.getElementById("feedback-root")!).render(
    <StrictMode><FeedbackProbe /></StrictMode>,
  );

  createRoot(document.getElementById("message-quote-root")!).render(
    <StrictMode><MessageQuoteProbe /></StrictMode>,
  );
}

// ── T23 会话内切模型(唯一入口)──────────────────────────────────────────────
//
// ModelSelector 是会话内换模型的唯一入口,候选项是 Radix DropdownMenuItem —— 而
// 2026-07-18 附件事故的根因类别正是"菜单项在受信点击派发过程中被同步卸载,杀死
// post-dispatch 副作用",对**任何** DropdownMenuItem 内的副作用都成立。jsdom 的
// fireEvent 不走 Radix 的 pointerdown→pointerup→select 真实序列,这一类物理上测不出。
//
// 这里 mount 的是生产组件本体;onSelect 回填 selectedId 与线上 App 的 selectModel
// 同构(用户可见事实 = 点完之后顶栏显示的就是新模型)。
const MODEL_MARKERS = {
  current: "MODEL_CURRENT_ALPHA",
  target: "MODEL_TARGET_BETA",
  degraded: "MODEL_DEGRADED_GAMMA",
} as const;
const MODEL_IDS = { current: "m-alpha", target: "m-beta", degraded: "m-gamma" } as const;

function ModelSelectorProbe() {
  const [selectedId, setSelectedId] = useState<string>(MODEL_IDS.current);
  return (
    <ModelSelector
      models={[
        { id: MODEL_IDS.current, display_name: MODEL_MARKERS.current },
        { id: MODEL_IDS.target, display_name: MODEL_MARKERS.target },
        { id: MODEL_IDS.degraded, display_name: MODEL_MARKERS.degraded, degraded: true },
      ]}
      selectedId={selectedId}
      onSelect={(id) => {
        window.__modelPicks.push(id);
        setSelectedId(id);
      }}
    />
  );
}

const MERMAID_OK = ["```mermaid", "graph TD; MERMAIDOKSTART-->MERMAIDOKEND;", "```"].join("\n");
const MERMAID_WIDE = [
  "```mermaid",
  "flowchart LR",
  "  subgraph G1[第一阶段]",
  "    A[需求收集与拆解] --> B[方案设计评审] --> C[核心模块开发] --> D[集成联调测试]",
  "  end",
  "  subgraph G2[第二阶段]",
  "    E[灰度发布验证] --> F[全量流量切换] --> G[监控指标巡检] --> H[复盘文档归档]",
  "  end",
  "  D --> E",
  "```",
].join("\n");
const MERMAID_BROKEN = ["```mermaid", "MERMAIDBROKENSOURCE {{{ not a diagram", "```"].join("\n");

const DENSITY_USER: User = {
  id: "density-user",
  displayName: "密度验收",
  roles: ["user"],
  role: "admin",
};

// INC-20260821-SESSION-LIST-NUL-READ-STORM:服务端 unread=false 回执到达前，
// 流式/session-list 快照会持续给出全新的 sessions 数组。真实 hook 必须只发一个
// mark-read；T44 在真 Chromium 里连续重渲染并统计真实 fetch。
function UnreadMarkReadProbe() {
  const [, setRevision] = useState(0);
  const [phase, setPhase] = useState<"running" | "terminal">("running");
  const authRef = useRef(createMemoryAuthSession(() => {}, "unread-browser-token"));
  useUnreadSessions({
    sessions: [
      phase === "running"
        ? { id: "unread-browser", title: "未读请求风暴探针", unread: true, runState: "running" }
        : {
            id: "unread-browser",
            title: "未读请求风暴探针",
            unread: true,
            runState: "idle",
            lastOutcome: "completed",
          },
    ],
    activeId: "unread-browser",
    userId: "unread-browser-user",
    auth: authRef.current,
  });
  useLayoutEffect(() => {
    window.__rerenderUnreadProbe = () => setRevision((value) => value + 1);
    window.__completeUnreadProbe = () => setPhase("terminal");
  }, []);
  return <output data-testid="unread-request-probe">ready</output>;
}

// PR2 设置壳：默认关闭，避免 Dialog 盖住其余 harness。T42 用受信点击打开后
// 锁 390 单列不横溢 / 五分区可切 / 1440 竖导航 168px。
function SettingsShellProbe() {
  const [open, setOpen] = useState(false);
  return (
    <TooltipProvider>
      <button type="button" onClick={() => setOpen(true)}>
        打开设置壳
      </button>
      <SettingsCenter
        open={open}
        auth={createMemoryAuthSession(() => {}, "settings-shell-token")}
        agentId="main"
        agents={[{ id: "main", name: "全能助手" }]}
        user={DENSITY_USER}
        theme="light"
        onClose={() => setOpen(false)}
        onSetTheme={() => {}}
        onOpenMemory={() => {}}
        onOpenManage={() => {}}
        onOpenRepo={() => {}}
        initialSection="about"
      />
    </TooltipProvider>
  );
}

export function mountDensityAndSettingsProbes(): void {
  window.__modelFixture = { markers: { ...MODEL_MARKERS }, ids: { ...MODEL_IDS } };

  createRoot(document.getElementById("model-selector-root")!).render(
    <StrictMode><ModelSelectorProbe /></StrictMode>,
  );

  // ── T24 markdown 富块(mermaid)────────────────────────────────────────────────

  createRoot(document.getElementById("markdown-rich-root")!).render(
    <StrictMode>
      <div data-testid="mermaid-ok"><Markdown>{MERMAID_OK}</Markdown></div>
      <div data-testid="mermaid-wide"><Markdown>{MERMAID_WIDE}</Markdown></div>
      <div data-testid="mermaid-broken"><Markdown>{MERMAID_BROKEN}</Markdown></div>
    </StrictMode>,
  );

  // PR1 Codex 密度门：真实 Sidebar（活跃竖条 / 顶栏入口权重），与 #root Composer、

  (window as unknown as { __densityGalleryOpens: number }).__densityGalleryOpens = 0;
  createRoot(document.getElementById("codex-density-root")!).render(
    <StrictMode>
      <div style={{ height: 640 }}>
        <Sidebar
          sessionData={{
            sessions: [
              {
                id: "density-active",
                title: "密度验收活跃会话",
                ownerUserId: DENSITY_USER.id,
                createdAt: Date.now() - 8 * 60_000,
                lastAt: Date.now(),
                updatedAt: new Date().toISOString(),
                messageCount: 3,
                lastMessagePreview: "浏览器契约：摘要不应显示",
              },
              {
                id: "density-idle",
                title: "密度验收空闲会话",
                ownerUserId: DENSITY_USER.id,
                createdAt: Date.now() - 8 * 60_000,
                lastAt: Date.now(),
                updatedAt: new Date().toISOString(),
                messageCount: 1,
              },
            ],
            activeId: "density-active",
          }}
          sessionActions={{
            onSelect: () => {},
            onNew: () => {},
            onRename: () => {},
            onDelete: () => {},
          }}
          workspaceNav={{
            onOpenExperts: () => {},
            onOpenSkills: () => {},
            onOpenPlugins: () => {},
          }}
          account={{
            user: DENSITY_USER,
            onOpenTutorial: () => {
              (window as unknown as { __densityGalleryOpens: number }).__densityGalleryOpens += 1;
            },
            onOpenOrg: () => {},
            onOpenAccount: () => {},
            onOpenMediaTasks: () => {},
            showAdmin: true,
            theme: "light",
            onCycleTheme: () => {},
          }}
        />
      </div>
    </StrictMode>,
  );

  createRoot(document.getElementById("unread-request-root")!).render(
    <StrictMode><UnreadMarkReadProbe /></StrictMode>,
  );

  createRoot(document.getElementById("settings-shell-root")!).render(
    <StrictMode>
      <SettingsShellProbe />
    </StrictMode>,
  );
}
