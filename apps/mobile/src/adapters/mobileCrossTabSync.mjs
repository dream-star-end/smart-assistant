/**
 * Mobile CrossTabSyncAdapter: single-WebView mobile host has no sibling browser tabs,
 * so cross-tab broadcasts are deterministic no-ops matching the client-core interface.
 */
export function createMobileCrossTabSyncAdapter() {
  return {
    publishSessionPersisted(_event) {},
    publishSessionDeleted(_event) {},
    publishAuthLogout() {},
    subscribe(_listener) {
      return () => {}
    },
  }
}
