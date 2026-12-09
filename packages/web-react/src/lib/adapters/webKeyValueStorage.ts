/**
 * Web `KeyValueStorageAdapter`：`localStorage` 直通。
 * 刻意**不吞异常**（隐私模式 / 被禁用时 `localStorage` 访问会抛 SecurityError）——
 * 调用方（如 `authHint`）需要自己决定 fail-open / fail-closed 语义。
 */
import type { KeyValueStorageAdapter } from "@openclaude/client-core/adapters";

export function createWebKeyValueStorage(): KeyValueStorageAdapter {
  return {
    getItem: (key) => localStorage.getItem(key),
    setItem: (key, value) => localStorage.setItem(key, value),
    removeItem: (key) => localStorage.removeItem(key),
  };
}
