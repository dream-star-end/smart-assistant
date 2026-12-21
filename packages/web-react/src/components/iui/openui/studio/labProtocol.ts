// Only these scalar inputs cross the VM boundary; never a DOM node or callback.
export type Tick = { t: number; inputs: number[] };
export type Job = Tick & { script: string };
export const sourceLimit = 6144;
export function safeTick(t: number, inputs: unknown): inputs is number[] {
  return Number.isFinite(t) && t >= 0 && t <= 20 && Array.isArray(inputs) && inputs.length <= 12 &&
    inputs.every(x => Number.isFinite(x) && Math.abs(x) <= 1e6);
}
export function safeProgram(script: unknown): script is string {
  return typeof script === "string" && !!script.trim() && script.length <= sourceLimit &&
    new TextEncoder().encode(script).length <= sourceLimit;
}
