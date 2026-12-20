# OpenUI streaming frame benchmark

Standalone local measurement, not a CI gate. Run the **same runner** against both worktrees (with their existing dependencies installed), sequentially on the same machine:

```sh
node evals/openui-frames/run.mjs --worktree ../wt-ocv5-1461 --out ../ocv5-1463-proof/perf-before.json
node evals/openui-frames/run.mjs --worktree . --out ../ocv5-1463-proof/perf-after.json
```

Defaults: 3 warm-ups, 30 measured trials (`--warmup`, `--samples` to override); omit `--out` for JSON on stdout. The selected tree supplies dependencies and the real `OpenUiBlock`/session; the fixture is always this runner's. Chrome loads the minified production bundle in memory, offline, with no server. This isolates the widget, not the Markdown/chat stack or the full app's styles.

Each trial mounts a fresh React root and widget session in the already-loaded page. Fixed source fragments (including partial tokens) advance on browser frames. A real ArrowRight edits the slider before the graph arrives; a second changes the graph while streaming; the terminal render switches `live` off. The harness aborts if it cannot exercise the expected path, but report values are not pass/fail thresholds.

- **First control:** first source fragment to a visible, enabled slider that accepts focus. Includes frame pacing; both key presses are verified through derived DOM output.
- **Total synchronous render:** sum of 32 production `flushSync(root.render(...))` calls, including initial and terminal renders but not frame waits, key events or unmount. Does not include work scheduled outside those calls.
- **Input → chart DOM / next frame:** trusted input capture to the observer seeing both expected chart values, and to the first animation-frame callback after that observation. The callback is not confirmation of paint.
- **State / identity:** early edited value across append snapshots and second edit through final; slider/figure node identity changes and missing snapshots after their first appearance (not a count of all low-level DOM mutations). Timings use nearest-rank p50/p95; raw samples are included.

### Compiler-only CPU probe

Run `node --import tsx evals/openui-frames/compile.mjs [worktree]` once per worktree. This uses the same two guide examples in three-code-unit fragments for both versions. It measures Node process CPU time (user + system; may include JIT and GC), not React rendering, model time, network latency, or server throughput. The optional worktree selects the implementation, not the inputs. A legacy tree uses its one-shot localProgram; the new one creates a fresh incremental compiler for each program. Final checked source must agree with the examples.

To reduce load bias, run the browser probe in new / old / old / new order with `--samples 15` per run, and the CPU probe after each run. Pool raw samples per implementation, not their percentiles. Shared hosts have considerable scheduling noise; inspect both tails and medians, never turn these numbers into gates.
