import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { localProgram } from "../program";
import { library } from "../library";
import OpenUiBlock from "../OpenUiBlock";
import { openLab } from "./labRunner";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });
const source = 'root = Col([a])\na = Lab("实验","canvas","(t,p)=>[[\'dot\',t,20,2,\'#112233\']]",[],5000)';
const check = (s: string) => localProgram(s, false, library.components).kind;

it("bounds the expanded graph, not just declarations, and requires literal guest sources", () => {
  expect(check(source)).toBe("ready");
  for (const s of [source.replace("[a]", "[a,a]"), source.replace("5000", "20001"),
    source.replace("canvas", "web"), source.replace("[]", "Array()"), source.replace("5000", "0"),
    source.replace("[a]", '[a,Timeline($i,"冲突",0,2)]') + "\n$i = 0",
    source.replace("[a]", '[a,VisualSheet("a","<p>hi</p>","")]'),
    source.replace("[]", "[1,2,3,4,5,6,7,8,9,10,11,12,13]"),
    'root = Col([s])\n$code = "()=>[]"\ns = Lab("实验","three",$code,[])',
    'root = Col([a])\na = VisualSheet("a","<p>hi</p>","",9999)']) expect(check(s)).toBe("invalid");
});

class MockWorker {
  static jobs: MockWorker[] = [];
  terminate = vi.fn();
  postMessage = vi.fn();
  onmessage?: (e: { data: unknown }) => void;
  constructor() { MockWorker.jobs.push(this); }
  emit() { this.onmessage?.({ data: { ok: true, frame: [["dot",1,2,3,"#ffffff"]] } }); }
}

it("is opt-in, waits for settled Markdown and terminates on unmount", async () => {
  vi.stubGlobal("Worker", MockWorker);
  MockWorker.jobs.length = 0;
  const el = render(<OpenUiBlock code={source} live />);
  expect(screen.queryByText("启动实验")).toBeNull();
  el.rerender(<OpenUiBlock code={source} />);
  const start = await screen.findByRole("button", { name: "启动实验" }, { timeout: 6000 });
  expect(MockWorker.jobs).toHaveLength(0);
  fireEvent.click(start);
  await waitFor(() => expect(MockWorker.jobs).toHaveLength(1));
  el.unmount();
  expect(MockWorker.jobs[0].terminate).toHaveBeenCalledOnce();
});

it("caps concurrent workers, coalesces ticks, terminates stalled VMs and ignores late answers", () => {
  vi.useFakeTimers();
  vi.stubGlobal("Worker", MockWorker);
  MockWorker.jobs.length = 0;
  const paint = vi.fn(), fail = vi.fn();
  const a = openLab("one", paint, fail)!, b = openLab("two", paint, fail)!;
  expect(openLab("three", paint, fail)).toBeUndefined();
  expect(fail).toHaveBeenCalledWith("busy");
  b.dispose();
  a.request(1, []); a.request(2, []); a.request(3, [5]);
  const worker = MockWorker.jobs[0];
  expect(worker.postMessage).toHaveBeenCalledTimes(1);
  worker.emit();
  vi.advanceTimersByTime(45);
  expect(worker.postMessage).toHaveBeenLastCalledWith({ script: "one", t: 3, inputs: [5] });
  vi.advanceTimersByTime(1000);
  expect(fail).toHaveBeenLastCalledWith("timeout");
  worker.emit(); a.dispose();
  expect(paint).toHaveBeenCalledOnce();
  expect(worker.terminate).toHaveBeenCalledOnce();
});
