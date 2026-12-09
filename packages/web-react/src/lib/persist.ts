/** OCV5-1167: pure merge/reconcile logic moved to @openclaude/client-core (zero-DOM). */
export * from "@openclaude/client-core/persist";
/** Browser IndexedDB host binding (Web SessionStorageAdapter implementation) stays in web-react. */
export { dbNameForUser, dispatchDbNameForUser, SessionStore } from "./chat/sessionIdbStore";
