import variant from "@jitl/quickjs-singlefile-browser-release-sync";
import { newQuickJSWASMModuleFromVariant, type QuickJSWASMModule } from "quickjs-emscripten-core";
import { safeProgram, safeTick, type Job } from "./labProtocol";

// This module is not imported on the page. The worker loads a bundled, pinned
// engine. No module loader, DOM, host object, function or I/O capability is bound.
let engine: Promise<QuickJSWASMModule> | undefined;
let cold = true;
export async function renderGuest({ script, t, inputs }: Job): Promise<unknown> {
  if (!safeProgram(script) || !safeTick(t, inputs)) throw new Error("input");
  const wasm = await (engine ??= newQuickJSWASMModuleFromVariant(variant));
  // New heap per call: seeking, replay and variable changes are independent of
  // previous frames, including partially executed code and queued microtasks.
  const rt = wasm.newRuntime();
  try {
    rt.setMemoryLimit(6 * 1024 * 1024);
    rt.setMaxStackSize(256 * 1024);
    const vm = rt.newContext({ intrinsics: { BaseObjects: true, Eval: true, JSON: true } });
    try {
      const expr = '"use strict";JSON.stringify((\n' + script + '\n)(' + t + ',' + JSON.stringify(inputs) + '))';
      // Do not charge heap initialization to a program. The first instruction
      // also pays for the browser’s lazy compilation of Wasm functions.
      const until = performance.now() + (cold ? 350 : 40);
      cold = false;
      // QuickJS calls the hook at entry too. A short task descheduled
      // before its first bytecode instruction should not time out. Keep an
      // independent interrupt-count ceiling even with a coarse browser clock.
      let checks = 0;
      rt.setInterruptHandler(() => ++checks >= 80 || (checks > 2 && performance.now() > until));
      const result = vm.evalCode(expr, "frame.js", { type: "global", strict: true });
      if (result.error) {
        result.error.dispose();
        throw new Error("guest");
      }
      try {
        if (vm.typeof(result.value) !== "string") throw new Error("output");
        const json = vm.getString(result.value);
        if (json.length > 32768) throw new Error("output");
        const data: unknown = JSON.parse(json);
        if (!Array.isArray(data) || !data.length || data.length > 256 ||
          !data.every(row => Array.isArray(row) && row.length <= 10 && row.every(v =>
            (typeof v === "string" && v.length <= 96) || Number.isFinite(v)))) throw new Error("output");
        return data;
      } finally { result.value.dispose(); }
    } finally { vm.dispose(); }
  } finally { rt.dispose(); }
}
