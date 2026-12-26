import type { SwarmMemberSnapshot } from "@openclaude/protocol/swarmTypes";

// Completed delegates can be resumed by name, but no longer occupy a live seat.
export function isArchivedSwarmMember(member: SwarmMemberSnapshot): boolean {
  return member.status === "killed" || member.delegateState === "completed";
}
