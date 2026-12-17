import type { RuntimePluginAccount } from "../../lib/connectors";

// The board badge and event list must count exactly the same enabled integrations.
const eventSources = new Set<RuntimePluginAccount["provider"]>(["knowledge_planet"]);

export function isActiveEventSource(account: RuntimePluginAccount): boolean {
  return account.status === "active" && eventSources.has(account.provider);
}
