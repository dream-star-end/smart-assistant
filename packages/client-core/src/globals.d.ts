/**
 * client-core 允许依赖的「宿主无关」最小全局：计时器 + console。
 * Web / Electron / React Native / Node 都提供这些；DOM 专有全局（window/document/…）不在此声明，
 * 因此任何误引用都会在 `tsc` 阶段失败。
 */
declare function setTimeout(handler: () => void, timeout?: number): unknown;
declare function clearTimeout(handle: unknown): void;
declare function setInterval(handler: () => void, timeout?: number): unknown;
declare function clearInterval(handle: unknown): void;
declare const console: {
  log(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  debug(...args: unknown[]): void;
};
declare const performance: { now(): number };
declare function structuredClone<T>(value: T): T;
