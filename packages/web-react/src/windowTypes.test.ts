// @vitest-environment node
import { readFileSync } from "node:fs";
import { expect, expectTypeOf, test } from "vitest";
import type { ShadowEntry, ShadowMismatch, ShadowObservation, ShadowStats } from "./lib/timeline/shadowLifecycle";
import type { TurnstileApi } from "./components/turnstileWindow";

test("Window keeps the existing timeline and widget contracts", () => {
  expectTypeOf<Window["__timelineLifecycleShadowStats"]>().toEqualTypeOf<ShadowStats | undefined>();
  expectTypeOf<Window["__timelineLifecycleLastShadow"]>().toEqualTypeOf<ShadowObservation | undefined>();
  expectTypeOf<ShadowObservation["entry"]>().toEqualTypeOf<ShadowEntry>();
  expectTypeOf<ShadowObservation["mismatches"]>().toEqualTypeOf<ShadowMismatch[]>();
  expectTypeOf<Window["turnstile"]>().toEqualTypeOf<TurnstileApi | undefined>();
});

// With isolatedModules a dependency path into a global augmentation can
// invalidate unrelated semantic diagnostics across the entire web project.
test.each([
  ["../../client-core/src/timeline/shadowLifecycle.ts", "../../client-core/src/timeline/shadowWindow.ts"],
  ["./components/TurnstileWidget.tsx", "./components/turnstileWindow.ts"],
])("%s keeps its Window augmentation in a dependency-free leaf", (implementation, leaf) => {
  const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
  expect(source(implementation)).not.toMatch(/\bdeclare\s+global\b/);
  const types = source(leaf);
  expect(types).toMatch(/\bdeclare\s+global\s*\{\s*interface\s+Window\b/);
  expect(types).not.toMatch(/\bimport\b|\bfrom\s*["']|\/\/\/\s*<reference\b/);
});
