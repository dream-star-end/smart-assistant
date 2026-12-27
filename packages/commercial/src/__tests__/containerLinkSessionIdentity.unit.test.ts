import assert from "node:assert/strict";
import test from "node:test";

import { inboundSessionKey } from "@openclaude/gateway";
import { containerLinkSessionKey, extractHelloPeerTargets } from "../ws/containerLinkHello.js";

test("hello registration and replay match the gateway webchat DM projection, ignoring a client key", () => {
  for (const agentId of [undefined, null, 12, "", "main", "agent-a"]) {
    for (const id of [undefined, null, 45, "", "normal", "f:ile/trip", ".demo_3", "中文"]) {
      const expected = inboundSessionKey({
        sessionKey: "agent:forged:webchat:dm:other", agentId, channel: "webchat", peer: { id, kind: "dm" },
      });
      assert.equal(containerLinkSessionKey(agentId, id), expected);
      assert.deepEqual(extractHelloPeerTargets([{ peerId: id, agentId, sessionKey: "fake" }]).sessionKeys,
        expected ? [expected] : []);
    }
  }
});
