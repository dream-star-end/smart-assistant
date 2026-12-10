/**
 * Mobile CrossTabSyncAdapter: single-WebView mobile host has no sibling browser tabs,
 * so cross-tab broadcasts are deterministic no-ops matching `@openclaude/client-core` CrossTabSyncAdapter.
 */
export function createMobileCrossTabSyncAdapter({
  channelName = 'oc_v5_mobile_crosstab',
  tabId = 'mobile_main_webview',
} = {}) {
  return {
    channelName,
    tabId,
    mode: /** @type {'noop'} */ ('noop'),
    publishSessionPersisted(_event) {},
    publishSessionDeleted(_event) {},
    publishAuthLogout() {},
    subscribe(_listener) {
      return () => {}
    },
    close() {},
  }
}
