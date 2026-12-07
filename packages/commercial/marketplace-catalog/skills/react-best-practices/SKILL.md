---
name: react-best-practices
description: "React 与 Next.js 性能工程与架构最佳实践指南（涵盖消除请求瀑布流、包体积优化、服务端渲染、客户端请求去重、重渲染抑制与渲染性能等 70 条按影响分级的规则）。编写、审查或重构 React/Next.js 代码时使用。"
version: 1.0.0
---

# React 与 Next.js 性能最佳实践（React Best Practices）

> **中文定位与适用场景**：本技能沉淀了 8 大类、共 70 条按性能影响程度（CRITICAL → LOW）分级的 React / Next.js 工程规则，并按类别收敛至 `references/` 目录中。当你编写新页面或组件、排查首屏慢与卡顿、评审前端 PR、优化打包体积（Bundle Size）或消除请求瀑布流（Waterfalls）时，按优先级读取对应参考文档并逐项落实。
>
> **OpenClaude 使用指引**：先看下表定位问题所属优先级类别，再按需读取 `references/01-*.md` 至 `references/08-*.md` 中的反例与正例代码，优先解决 CRITICAL/HIGH 级瓶颈（异步瀑布流、包体积、服务端序列化与并发拉取），再处理局部重渲染与微优化。

## When to Apply

Reference these guidelines when:
- Writing new React components or Next.js pages / App Router routes
- Implementing client-side or server-side data fetching
- Reviewing React/Next.js code for performance bottlenecks
- Refactoring existing components to cut re-renders or hydration issues
- Optimizing initial bundle size, LCP, INP, or Time to Interactive

## Rule Categories by Priority & Reference Index

| Priority | Category | Impact | Prefix | Reference File |
|----------|----------|--------|--------|----------------|
| 1 | Eliminating Waterfalls | CRITICAL | `async-` | [references/01-async-waterfalls.md](references/01-async-waterfalls.md) |
| 2 | Bundle Size Optimization | CRITICAL | `bundle-` | [references/02-bundle-size.md](references/02-bundle-size.md) |
| 3 | Server-Side Performance | HIGH | `server-` | [references/03-server-performance.md](references/03-server-performance.md) |
| 4 | Client-Side Data Fetching | MEDIUM-HIGH | `client-` | [references/04-client-data-fetching.md](references/04-client-data-fetching.md) |
| 5 | Re-render Optimization | MEDIUM | `rerender-` | [references/05-rerender-optimization.md](references/05-rerender-optimization.md) |
| 6 | Rendering Performance | MEDIUM | `rendering-` | [references/06-rendering-performance.md](references/06-rendering-performance.md) |
| 7 | JavaScript Performance | LOW-MEDIUM | `js-` | [references/07-javascript-performance.md](references/07-javascript-performance.md) |
| 8 | Advanced Patterns | LOW | `advanced-` | [references/08-advanced-patterns.md](references/08-advanced-patterns.md) |

## Quick Reference (All 70 Rules)

### 1. Eliminating Waterfalls (CRITICAL) — `references/01-async-waterfalls.md`

- `async-cheap-condition-before-await` - Check cheap sync conditions before awaiting flags or remote values
- `async-defer-await` - Move await into branches where actually used
- `async-parallel` - Use `Promise.all()` for independent operations
- `async-dependencies` - Use `better-all` for partial dependencies
- `async-api-routes` - Start promises early, await late in API routes
- `async-suspense-boundaries` - Use Suspense to stream content

### 2. Bundle Size Optimization (CRITICAL) — `references/02-bundle-size.md`

- `bundle-barrel-imports` - Import directly, avoid barrel files
- `bundle-analyzable-paths` - Prefer statically analyzable import and file-system paths to avoid broad bundles and traces
- `bundle-dynamic-imports` - Use `next/dynamic` (or `React.lazy`) for heavy components
- `bundle-defer-third-party` - Load analytics/logging after hydration
- `bundle-conditional` - Load modules only when feature is activated
- `bundle-preload` - Preload on hover/focus for perceived speed

### 3. Server-Side Performance (HIGH) — `references/03-server-performance.md`

- `server-auth-actions` - Authenticate server actions like API routes
- `server-cache-react` - Use `React.cache()` for per-request deduplication
- `server-cache-lru` - Use LRU cache for cross-request caching
- `server-dedup-props` - Avoid duplicate serialization in RSC props
- `server-hoist-static-io` - Hoist static I/O (fonts, logos) to module level
- `server-no-shared-module-state` - Avoid module-level mutable request state in RSC/SSR
- `server-serialization` - Minimize data passed to client components
- `server-parallel-fetching` - Restructure components to parallelize fetches
- `server-parallel-nested-fetching` - Chain nested fetches per item in `Promise.all`
- `server-after-nonblocking` - Use `after()` for non-blocking operations

### 4. Client-Side Data Fetching (MEDIUM-HIGH) — `references/04-client-data-fetching.md`

- `client-swr-dedup` - Use SWR / React Query for automatic request deduplication
- `client-event-listeners` - Deduplicate global event listeners
- `client-passive-event-listeners` - Use passive listeners for scroll/touch
- `client-localstorage-schema` - Version and minimize `localStorage` data

### 5. Re-render Optimization (MEDIUM) — `references/05-rerender-optimization.md`

- `rerender-defer-reads` - Don't subscribe to state only used in callbacks
- `rerender-memo` - Extract expensive work into memoized components
- `rerender-memo-with-default-value` - Hoist default non-primitive props
- `rerender-dependencies` - Use primitive dependencies in effects
- `rerender-derived-state` - Subscribe to derived booleans, not raw values
- `rerender-derived-state-no-effect` - Derive state during render, not effects
- `rerender-functional-setstate` - Use functional `setState` for stable callbacks
- `rerender-lazy-state-init` - Pass initializer function to `useState` for expensive values
- `rerender-simple-expression-in-memo` - Avoid `useMemo` for simple primitives
- `rerender-split-combined-hooks` - Split hooks with independent dependencies
- `rerender-move-effect-to-event` - Put interaction logic in event handlers
- `rerender-transitions` - Use `startTransition` for non-urgent updates
- `rerender-use-deferred-value` - Defer expensive renders to keep input responsive
- `rerender-use-ref-transient-values` - Use refs for transient frequent values
- `rerender-no-inline-components` - Don't define components inside components

### 6. Rendering Performance (MEDIUM) — `references/06-rendering-performance.md`

- `rendering-animate-svg-wrapper` - Animate a `div` wrapper, not the SVG element directly
- `rendering-content-visibility` - Use `content-visibility: auto` for long lists
- `rendering-hoist-jsx` - Extract static JSX outside components
- `rendering-svg-precision` - Reduce SVG coordinate precision
- `rendering-hydration-no-flicker` - Use a minimal synchronous boot script before hydration for client-only preferences
- `rendering-hydration-suppress-warning` - Suppress expected hydration mismatches narrowly
- `rendering-activity` - Use `<Activity>` component for show/hide state preservation
- `rendering-conditional-render` - Use ternary, not `&&`, for numeric/falsy conditionals
- `rendering-usetransition-loading` - Prefer `useTransition` for pending/loading state
- `rendering-resource-hints` - Use React DOM resource hints for preloading
- `rendering-script-defer-async` - Use `defer` or `async` (or `next/script` strategies) for external scripts

### 7. JavaScript Performance (LOW-MEDIUM) — `references/07-javascript-performance.md`

- `js-batch-dom-css` - Group CSS changes via classes or `cssText`
- `js-index-maps` - Build `Map` for repeated lookups
- `js-cache-property-access` - Cache object properties in hot loops
- `js-cache-function-results` - Cache pure function results in module-level `Map`
- `js-cache-storage` - Cache `localStorage`/`sessionStorage` reads in memory
- `js-combine-iterations` - Combine multiple `filter`/`map` chains into one loop
- `js-length-check-first` - Check array length before expensive comparison
- `js-early-exit` - Return early from functions
- `js-hoist-regexp` - Hoist `RegExp` creation outside loops/renders
- `js-min-max-loop` - Use a single loop for min/max instead of sorting
- `js-set-map-lookups` - Use `Set`/`Map` for O(1) lookups
- `js-tosorted-immutable` - Use `toSorted()` for immutability
- `js-flatmap-filter` - Use `flatMap` to map and filter in one pass
- `js-request-idle-callback` - Defer non-critical work to browser idle time

### 8. Advanced Patterns (LOW) — `references/08-advanced-patterns.md`

- `advanced-effect-event-deps` - Don't put `useEffectEvent` results in effect deps
- `advanced-event-handler-refs` - Store event handlers in refs
- `advanced-init-once` - Initialize app-level singletons once per load
- `advanced-use-latest` - `useLatest` pattern for stable callback refs

## How to Use

1. Start from the highest-impact category relevant to the user's code (`01-async-waterfalls.md`, `02-bundle-size.md`, `03-server-performance.md`).
2. Read the corresponding category file under `references/` to inspect exact incorrect vs. correct implementations and trade-offs.
3. Apply targeted, minimal improvements and verify with build/test/bundle metrics rather than speculative micro-optimizations.

---

## 上游开源来源与致谢

- 上游仓库：[vercel-labs/agent-skills](https://github.com/vercel-labs/agent-skills)（`skills/react-best-practices`）
- 开源协议：MIT License（完整协议文本见同目录 `LICENSE`）
- OpenClaude 平台适配：补充中文定位与优先级使用指引，并将上游 70 条独立规则按 8 个优先级类别合并收敛至 `references/01-*.md` ~ `08-*.md` 以便高效查阅。
