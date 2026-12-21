// @vitest-environment node
import { describe, expect, it } from "vitest";
import { renderGuest } from "./guest";

const frame = (script: string) => renderGuest({ script, t: 3, inputs: [8] });
describe("unprivileged frame VM", () => {
  it("runs math without installing DOM, host, storage, worker or transport capabilities", async () => {
    const script = "(t,p)=>[['dot',Math.pow(t,2),p[0],4,'#123456']]";
    expect(await frame(script)).toEqual([["dot", 9, 8, 4, "#123456"]]);
    expect(await frame("()=>[[typeof fetch,typeof XMLHttpRequest,typeof document,typeof postMessage,typeof importScripts,typeof localStorage,typeof process,typeof WebSocket]]"))
      .toEqual([Array(8).fill("undefined")]);
  });
  it("does not retain guest state between renders or after a fault", async () => {
    const code = "()=>[[globalThis.count=(globalThis.count||0)+1]]";
    expect(await frame(code)).toEqual([[1]]);
    await expect(frame("()=>{while(true){}}")).rejects.toThrow();
    expect(await frame(code)).toEqual([[1]]);
  });
  it.each(["()=>({})", "()=>[['x'.repeat(130)]]", "()=>[[[3]]]", "()=>Array(258).fill([1])",
    "()=>{'x'.repeat(24000000);return [[1]]}", "()=>fetch('https://example.invalid')", "x".repeat(6200)])(
    "rejects malformed or excessive outputs without reflecting source %#", async code => {
      await expect(frame(code)).rejects.toThrow();
    });
});
