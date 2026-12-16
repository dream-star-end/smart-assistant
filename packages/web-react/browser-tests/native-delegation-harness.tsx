import { createRoot } from "react-dom/client";
import { useState } from "react";
import { UltraAvailabilityContext, useUltraConsent } from "../src/lib/useUltraConsent";
import type { AuthSession } from "../src/lib/types";
import { ModelSelectorExtras } from "../src/components/ModelSelectorExtras";
import { ModelSelector } from "../src/components/ModelSelector";
import { UltraPickerContext, useUltraOnce, useCodexUltraTurn, type UltraOffer } from "../src/lib/codexUltraTurn";
import { AgentGroupCard } from "../src/components/chat/AgentGroupCard";
import { createSession, type ChatMessage } from "../src/lib/chat/model";
import { coalesceProcessIdentities } from "@openclaude/client-core/persist";
import { applyOutboundContentBlocks, type OutboundBlockContext } from "@openclaude/client-core/chat/reducers/outboundBlockHandlers";

const root = createRoot(document.getElementById("root")!);
const auth = { snapshot: () => ({ epoch: 1, token: "offline" }) } as unknown as AuthSession;
function Consent() {
  const seed = (window as Window & { isolatedOffer: UltraOffer }).isolatedOffer;
  const [model, setModel] = useState(seed.model);
  const [status, setStatus] = useState("");
  const [writes, setWrites] = useState(0);
  const [open, setOpen] = useState(false);
  const turn = useUltraConsent({ pickerOpen: open, auth, model, engine: "codex", mode: "team", effort: "max",
    agentId: "main", session: seed.session.split(":").at(-1)!, standardSpeed: true, enabled: true });
  return <main>
    <UltraAvailabilityContext.Provider value={turn.availability}>
      <UltraPickerContext.Provider value={turn.picker}>
        <ModelSelector open={open} onOpenChange={setOpen} placement="composer" models={[{ id: model, display_name: model }]} selectedId={model}
          onSelect={setModel} parentEngine="codex" collabMode="team"
          effortSupported={["high", "max"]} effortActive="max" onSelectEffort={() => setWrites(n => n + 1)} />
      </UltraPickerContext.Provider>
    </UltraAvailabilityContext.Provider>
    {turn.picker?.active && <strong>Ultra 仅本次</strong>}
    {turn.notice && <p role="alert">{turn.notice}</p>}
    <button onClick={() => setModel(model + "-400k")}>换模型</button>
    <button onClick={() => {
      const send = () => turn.send("Compare two independent datasets.", true, () => "ordinary");
      const first = send(), second = send();
      void Promise.resolve(first).then(v => setStatus(String(v) + "/" + String(second)));
    }}>本次发送</button>
    <output>{status} · 写入偏好 {writes}</output>
  </main>;
}
function Direct() {
  const model = innerWidth < 640 ? "gpt-6.2-sol" : "gpt-6.3-astra";
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [sent, setSent] = useState<string[]>([]);
  const [writes, setWrites] = useState(0);
  const mode = innerWidth < 640 ? "team" : "solo";
  const turn = useUltraOnce({ model, mode, session: "draft", engine: "codex", standardSpeed: true }, true);
  return <main>
    <UltraPickerContext.Provider value={turn.picker}>
      <ModelSelector open={open} onOpenChange={setOpen} placement="composer" models={[{ id: model, display_name: model }]}
        selectedId={model} onSelect={() => {}} parentEngine="codex" collabMode={mode}
        effortSupported={["high", "max"]} effortActive="max" onSelectEffort={() => setWrites(n => n + 1)} />
    </UltraPickerContext.Provider>
    <textarea aria-label="新草稿" value={text} onChange={e => setText(e.target.value)} />
    <button onClick={() => {
      const send = () => turn.send(true, async once => {
        setSent(rows => [...rows, (once ?? "ordinary") + ":" + text]);
        return true;
      });
      void send();
      if (turn.picker?.active) void send();
    }}>发送草稿</button>
    <output>{sent.join("|")} · {writes}</output>
  </main>;
}
function Pilot() {
  const bridge = (window as Window & { isolatedOffer?: UltraOffer }).isolatedOffer;
  const [model, setModel] = useState(bridge?.model ?? "gpt-6.3-astra");
  const [outcome, setOutcome] = useState("");
  const [decision, setDecision] = useState("");
  const [writes, setWrites] = useState(0);
  const [offer] = useState(() => bridge ?? ({
    id: "offline", model: "gpt-6.3-astra", session: "test", mode: "team", expiresAt: Date.now() + 30000,
  }));
  const hash = location.hash;
  const mode = hash === "#advisor" ? "advisor" : "team";
  const controller = useCodexUltraTurn({ model, session: offer.session, mode, engine: "codex",
    standardSpeed: hash !== "#fast" }, hash === "#absent" ? undefined : offer);
  return <main><UltraPickerContext.Provider value={controller.picker}>
    {bridge ? <ModelSelector
      placement="composer" models={[{ id: model, display_name: model }]} selectedId={model}
      onSelect={setModel} parentEngine="codex" collabMode={mode}
      effortSupported={["high", "max"]} effortActive="max" onSelectEffort={() => setWrites(n => n + 1)}
    /> : <ModelSelectorExtras
      layout={innerWidth < 640 ? "dock" : "column"} label={model}
      models={[]} selectedId={model} tierLabel={null} effectiveMultiplier={1}
      selectedCursor={undefined} cursorMembers={[]} cursorEfforts={[]}
      showCursorEffort={false} showCursorFast={false} showGrokFast={false}
      showServiceTiers={false} availableServiceTiers={[]} effectiveServiceTier={null}
      fastTierMult={2} ultraTierMult={6} showCursorContextTier={false} activeCursorContextTier="standard"
      showContextTier={false} selectedContext={null} contextMembers={[]}
      showPlatformEffort effortSupported={["high","max"]} effortActive="max"
      parentEngine="codex" collabMode={mode}
      onSelectEffort={() => setWrites(n => n + 1)}
      onOpenChange={() => {}} onRememberAndSelect={() => {}} onSelectCursor={() => {}} onSelectContext={async () => {}}
    />}
    </UltraPickerContext.Provider>
    {controller.picker?.active && <strong>Ultra 仅本次</strong>}
    {controller.stale && <p role="alert">Ultra 已失效，请重新选择</p>}
    <button onClick={() => setModel(v => v === offer.model ? v + "-400k" : offer.model)}>换模型</button>
    <button onClick={() => {
      const first = controller.take();
      setDecision(JSON.stringify(first));
      setOutcome(first.kind + "/" + controller.take().kind);
    }}>本次发送</button>
    <output data-decision={decision}>{outcome} · 写入偏好 {writes}</output>
  </main>;
}
const sess = createSession({ id: "test", agentId: "main" });
const ctx = { frame: {}, isCronPush: false, effects: {}, frameTurnOwnerId: "t" } as OutboundBlockContext;
function paint(rows: ChatMessage[]) {
  root.render(<main className="mx-auto max-w-2xl p-3">
    {rows.map(msg => <AgentGroupCard key={msg.id} msg={msg} />)}
  </main>);
}
const saved = sessionStorage.getItem("native-test");
if (location.search === "?direct") {
  root.render(<Direct />);
} else if (location.search === "?consent") {
  root.render(<Consent />);
} else if (location.search === "?pilot") {
  root.render(<Pilot />);
} else if (saved) {
  paint(coalesceProcessIdentities(JSON.parse(saved)));
} else {
  for (const revision of [1, 2, 1, 2]) {
    applyOutboundContentBlocks(sess, [{
      kind: "tool_use", blockId: "call", toolName: "Agent", partial: false,
      inputJson: { nativeDelegation: {
        version: 1, engine: "codex", revision,
        members: [{ state: revision === 2 ? "completed" : "running" },
          { state: "running", actualModel: "gpt-example-very-long-actual-model-name" }],
      } },
    }], ctx);
  }
  paint(structuredClone(sess.messages));
  applyOutboundContentBlocks(sess, [{
    kind: "tool_result", toolName: "Agent", toolUseBlockId: "call", output: "子任务结果待确认", isError: false,
  }], ctx);
  sessionStorage.setItem("native-test", JSON.stringify(sess.messages.map(m => ({ ...m, role: "tool", _source: "server" }))));
}
