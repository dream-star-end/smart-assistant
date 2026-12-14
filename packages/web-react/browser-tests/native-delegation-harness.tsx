import { createRoot } from "react-dom/client";
import { AgentGroupCard } from "../src/components/chat/AgentGroupCard";
import { createSession, type ChatMessage } from "../src/lib/chat/model";
import { coalesceProcessIdentities } from "@openclaude/client-core/persist";
import { applyOutboundContentBlocks, type OutboundBlockContext } from "@openclaude/client-core/chat/reducers/outboundBlockHandlers";

const root = createRoot(document.getElementById("root")!);
const sess = createSession({ id: "test", agentId: "main" });
const ctx = { frame: {}, isCronPush: false, effects: {}, frameTurnOwnerId: "t" } as OutboundBlockContext;
function paint(rows: ChatMessage[]) {
  root.render(<main className="mx-auto max-w-2xl p-3">
    {rows.map(msg => <AgentGroupCard key={msg.id} msg={msg} />)}
  </main>);
}
const saved = sessionStorage.getItem("native-test");
if (saved) {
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
