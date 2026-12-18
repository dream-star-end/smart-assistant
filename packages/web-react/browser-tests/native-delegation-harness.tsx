import { createRoot } from "react-dom/client";
import { Composer } from "../src/components/Composer";
import { canRunPersistent } from "../src/lib/persistentTurn";
import { useState } from "react";
import { useUltraConsent } from "../src/lib/useUltraConsent";
import type { AuthSession } from "../src/lib/types";
import { ModelSelectorExtras } from "../src/components/ModelSelectorExtras";
import { ModelSelector } from "../src/components/ModelSelector";
import { type UltraPicker, useCodexUltraTurn, type UltraOffer } from "../src/lib/codexUltraTurn";
import { useSessionEngineOptions } from "../src/hooks/useSessionEngineOptions";
import { effortForModel, sessionEffortsFor } from "../src/lib/modelPreferences";
import { AgentGroupCard } from "../src/components/chat/AgentGroupCard";
import { createSession, type ChatMessage } from "../src/lib/chat/model";
import { coalesceProcessIdentities } from "@openclaude/client-core/persist";
import { applyOutboundContentBlocks, type OutboundBlockContext } from "@openclaude/client-core/chat/reducers/outboundBlockHandlers";

const root = createRoot(document.getElementById("root")!);
const auth = { snapshot: () => ({ epoch: 1, token: "offline" }) } as unknown as AuthSession;
// Only the isolated worker tests consume an expiring offer. Regular chat
// exercises the standard session selector below, without this adapter.
function isolatedOptions(picker: UltraPicker | undefined, write: () => void) {
  return {
    effortSupported: picker ? ["high", "max", "ultra"] : ["high", "max"],
    effortActive: picker?.active ? "ultra" as const : "max" as const,
    onSelectEffort(value: string | null) {
      if (value === "ultra" && picker) return picker.select(true);
      picker?.select(false);
      write();
    },
  };
}
function Consent() {
  const seed = (window as Window & { isolatedOffer: UltraOffer }).isolatedOffer;
  const [model, setModel] = useState(seed.model);
  const [status, setStatus] = useState("");
  const [writes, setWrites] = useState(0);
  const [open, setOpen] = useState(false);
  const turn = useUltraConsent({ pickerOpen: open, auth, model, engine: "codex", mode: "team", effort: "max",
    agentId: "main", session: seed.session.split(":").at(-1)!, standardSpeed: true, enabled: true });
  return <main>
    <ModelSelector open={open} onOpenChange={setOpen} placement="composer" models={[{ id: model, display_name: model }]} selectedId={model}
      onSelect={setModel} parentEngine="codex" collabMode="team"
      {...isolatedOptions(turn.picker, () => setWrites(n => n + 1))} />
    {turn.availability?.detail && <p role="status">{turn.availability.detail}</p>}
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
function Persistent() {
  const model = { id: "gpt-6.3-astra", display_name: "GPT-6.3 Astra", engine: "codex" as const };
  const [sent, setSent] = useState("");
  return <main className="mx-auto max-w-2xl p-3">
    <Composer activeModelId={model.id} activeModel={model} persistentAvailable={canRunPersistent(model, "solo")}
      modelSlot={<ModelSelector placement="composer" models={[model]} selectedId={model.id} onSelect={() => {}}
        effortSupported={["low", "medium", "high", "xhigh", "max", "ultra"]} effortActive="max" onSelectEffort={() => {}} />}
      onSend={(text, _media, _reply, _target, _handoff, limits) => {
        setSent(limits ? `${text}:${limits.minutes}/${limits.tokens}` : `${text}:normal`);
        return true;
      }} />
    <output>{sent}</output>
  </main>;
}
function Direct() {
  const model = innerWidth < 640 ? "gpt-6.2-sol" : "gpt-6.3-astra";
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [sent, setSent] = useState<string[]>([]);
  const mode = innerWidth < 640 ? "team" : "solo";
  const { sessionEffort, setSessionEffort } = useSessionEngineOptions("chat");
  const models = [{ id: model, display_name: model, engine: "codex" as const, supported_efforts: ["high" as const, "max" as const] }];
  const ctx = { enabled: true, mode };
  const effort = effortForModel(models, model, sessionEffort, ctx);
  return <main>
    <ModelSelector open={open} onOpenChange={setOpen} placement="composer" models={models}
      selectedId={model} onSelect={() => {}} parentEngine="codex" collabMode={mode}
      effortSupported={sessionEffortsFor(models[0], ctx)} effortActive={effort} onSelectEffort={setSessionEffort} />
    <textarea aria-label="新草稿" value={text} onChange={e => setText(e.target.value)} />
    <button onClick={() => setSent(rows => [...rows, effort + ":" + text])}>发送草稿</button>
    <output>{sent.join("|")}</output>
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
  const options = isolatedOptions(controller.picker, () => setWrites(n => n + 1));
  return <main>
    {bridge ? <ModelSelector
      placement="composer" models={[{ id: model, display_name: model }]} selectedId={model}
      onSelect={setModel} parentEngine="codex" collabMode={mode}
      {...options}
    /> : <ModelSelectorExtras
      layout={innerWidth < 640 ? "dock" : "column"} label={model}
      models={[]} selectedId={model} tierLabel={null} effectiveMultiplier={1}
      selectedCursor={undefined} cursorMembers={[]} cursorEfforts={[]}
      showCursorEffort={false} showCursorFast={false} showGrokFast={false}
      showServiceTiers={false} availableServiceTiers={[]} effectiveServiceTier={null}
      fastTierMult={2} ultraTierMult={6} showCursorContextTier={false} activeCursorContextTier="standard"
      showContextTier={false} selectedContext={null} contextMembers={[]}
      showPlatformEffort {...options}
      parentEngine="codex" collabMode={mode}
      onOpenChange={() => {}} onRememberAndSelect={() => {}} onSelectCursor={() => {}} onSelectContext={async () => {}}
    />}
    {controller.picker?.active && <strong>Ultra · 仅本次</strong>}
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
if (location.search === "?persistent") {
  root.render(<Persistent />);
} else if (location.search === "?direct") {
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
