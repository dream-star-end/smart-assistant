import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import OpenUiBlock from "./src/components/iui/openui/OpenUiBlock";
import { createOpenUiSession, OpenUiSession } from "./src/lib/chat/openUiSession";

const host = document.querySelector<HTMLElement>("#bench")!;
const slider = () => host.querySelector<HTMLInputElement>('input[type="range"]');
const chart = () => host.querySelector("figure");
const chartNumbers = () => [...(chart()?.querySelectorAll(".oc-oui-v-num") ?? [])].map(el => el.textContent).join("/");
const expected = (qty: number) => `${qty * 20}元/${qty * 100}元`;
const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
const check = (ok: unknown, message: string) => { if (!ok) throw new Error(message); };

const details = Array.from({ length: 12 }, (_, i) => `item${i}`);
const head = [
  "root = Col([title, slide, summary, graph, " + details.join(", ") + ", end])\n$qty = ",
  '3\ntitle = Title("出行预算")\nslide = Slider($qty, "人',
  '数", 1, 9, 1, "人")\n',
];
const summary = 'summary = Metric("合计", $qty * 120, "元")\n';
const graph = 'graph = Bars("分项", ["车票", "住宿"], [$qty * 20, $qty * 100], "元")\n';
const middle = [graph.slice(0, 16), graph.slice(16, 46), graph.slice(46),
  ...details.flatMap((id, i) => [
    `${id} = Metric("预留 ${i + 1}", $qty * `,
    `${i + 1}, "元")\n`,
  ]),
];
const terminal = 'end = Caption("试算结束")\n';

async function until(predicate: () => unknown, message: string) {
  const deadline = performance.now() + 3_000;
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error(message);
    await nextFrame();
  }
}

function trial() {
  const root = createRoot(host);
  const session = createOpenUiSession();
  let source = "";
  let syncRenderTotalMs = 0;
  let renders = 0;
  let firstControlMs = 0;
  let inputToChartDomMs: number | undefined;
  let inputToNextFrameMs: number | undefined;
  let previousSlider: HTMLInputElement | null = null;
  let previousChart: HTMLElement | null = null;
  let sliderReplacements = 0, chartReplacements = 0;
  let sliderMissingSnapshots = 0, chartMissingSnapshots = 0;
  let editedValueHeld = true;

  function sampleNodes(checkEarlyEdit = false) {
    const currentSlider = slider();
    const currentChart = chart();
    if (currentSlider && previousSlider && currentSlider !== previousSlider) sliderReplacements++;
    if (currentChart && previousChart && currentChart !== previousChart) chartReplacements++;
    if (previousSlider && !currentSlider) sliderMissingSnapshots++;
    if (previousChart && !currentChart) chartMissingSnapshots++;
    previousSlider = currentSlider ?? previousSlider;
    previousChart = currentChart ?? previousChart;
    if (checkEarlyEdit && currentSlider?.value !== "4") editedValueHeld = false;
  }

  function draw(delta: string, live: boolean) {
    source += delta;
    const start = performance.now();
    flushSync(() => root.render(
      <OpenUiSession.Provider value={session}>
        <OpenUiBlock code={source} live={live} blockId="bench:0" />
      </OpenUiSession.Provider>,
    ));
    syncRenderTotalMs += performance.now() - start;
    renders++;
  }

  // Arm before Playwright presses the key. Both timestamps come from Chrome's
  // clock; waiting on the runner/CDP is not part of the measured interval.
  let cancelInput = () => {};
  function armChartInput(qty: number) {
    let started: number | undefined;
    const onInput = (event: Event) => {
      if (event.isTrusted && event.target === slider()) started = performance.now();
    };
    const observer = new MutationObserver(() => {
      if (started === undefined || chartNumbers() !== expected(qty)) return;
      const inputAt = started;
      inputToChartDomMs = performance.now() - inputAt;
      cancelInput();
      requestAnimationFrame(() => { inputToNextFrameMs = performance.now() - inputAt; });
    });
    host.addEventListener("input", onInput, true);
    observer.observe(host, { subtree: true, childList: true, characterData: true });
    cancelInput = () => {
      host.removeEventListener("input", onInput, true);
      observer.disconnect();
    };
  }

  return {
    async mount() {
      const start = performance.now();
      for (const delta of head) {
        draw(delta, true);
        const control = slider();
        if (!firstControlMs && control && !control.disabled && control.getClientRects().length) {
          control.focus({ preventScroll: true });
          if (document.activeElement === control) firstControlMs = performance.now() - start;
        }
        await nextFrame();
      }
      check(firstControlMs > 0 && slider()?.value === "3" && !chart(), "initial slider/graph fixture mismatch");
      sampleNodes();
      draw(summary, true);
      await nextFrame();
      sampleNodes();
    },
    async append() {
      await until(() => slider()?.value === "4" && host.querySelector(".oc-oui-v-key")?.textContent === "480元",
        "trusted key did not update the live slider and summary before chart delivery");
      for (const delta of middle) {
        draw(delta, true);
        await nextFrame();
        sampleNodes(true);
      }
      await until(() => chartNumbers() === expected(Number(slider()?.value)), "live chart did not reflect current input");
      sampleNodes(true);
      const beforeChartInput = Number(slider()?.value);
      armChartInput(beforeChartInput + 1);
      return beforeChartInput;
    },
    async finish(beforeChartInput: number) {
      const edited = beforeChartInput + 1;
      await until(() => inputToNextFrameMs !== undefined, "trusted key did not update the chart before final");
      check(Number(slider()?.value) === edited, "slider did not reflect chart input");
      sampleNodes();
      draw(terminal, false);
      await until(() => host.textContent?.includes("试算结束") &&
        chartNumbers() === expected(Number(slider()?.value)), "final chart/caption mismatch");
      sampleNodes();
      return {
        renders, firstControlMs, syncRenderTotalMs, inputToChartDomMs, inputToNextFrameMs,
        editedValueHeld, finalValueHeld: Number(slider()?.value) === edited,
        beforeChartInput, finalValue: Number(slider()?.value),
        sliderReplacements, chartReplacements, sliderMissingSnapshots, chartMissingSnapshots,
      };
    },
    unmount() { cancelInput(); root.unmount(); },
  };
}

let active: ReturnType<typeof trial>;
Object.assign(window, {
  openUiBench: {
    mount() { active = trial(); return active.mount(); },
    append: () => active.append(),
    finish: (qty: number) => active.finish(qty),
    unmount: () => active.unmount(),
  },
});
