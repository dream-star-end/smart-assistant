/**
 * 判断键盘事件是否正处于输入法（IME）组词预编辑阶段。
 * 兼容 React SyntheticEvent 与原生 KeyboardEvent（macOS/Windows 拼音与日文 IME）：
 * - `nativeEvent.isComposing === true` / `isComposing === true`
 * - `keyCode === 229`（Chromium/WebKit IME 占位键码）
 * - `key === "Process"`（W3C UI Events IME 占位键名）
 */
export type ImeKeyEventLike = {
  readonly isComposing?: boolean;
  readonly keyCode?: number;
  readonly key?: string;
  readonly nativeEvent?: {
    readonly isComposing?: boolean;
    readonly keyCode?: number;
  } | null;
};

export function isImeComposingKeyEvent(e: ImeKeyEventLike): boolean {
  return (
    e.nativeEvent?.isComposing === true ||
    e.isComposing === true ||
    e.keyCode === 229 ||
    e.nativeEvent?.keyCode === 229 ||
    e.key === "Process"
  );
}
